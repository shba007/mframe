//! Several devices in one process, each with its own server, state and cache. They talk
//! over real HTTP. Only putting the picture on a screen is left out.

use super::*;
use crate::models::{WallpaperItem, WallpaperVariants};

const WAIT: Duration = Duration::from_secs(15);

struct Device {
    rt: AppRuntime,
    dir: PathBuf,
    server: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for Device {
    fn drop(&mut self) {
        self.go_offline();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Device {
    async fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("mframe-chain-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let inner = Arc::new(RwLock::new(RuntimeInner {
            settings: AppSettings {
                device_id: name.to_string(),
                device_name: name.to_string(),
                registry_urls: Vec::new(),
                auto_apply: true,
                default_remote_target: "both".to_string(),
            },
            paired_peers: Vec::new(),
            discovered: HashMap::new(),
            active_wallpaper: None,
            unapplied: None,
            server_problem: None,
            pairing_until: None,
            totp: generate_totp(),
        }));
        // No kept connections, so that a device that is offline really is.
        let http_client = reqwest::Client::builder()
            .pool_max_idle_per_host(0)
            .build()
            .unwrap();
        let cache_dir = dir.join("cache");
        let rt = AppRuntime {
            files: PeerFiles {
                inner: inner.clone(),
                client: http_client.clone(),
                cache_dir: cache_dir.clone(),
                busy: Default::default(),
            },
            inner,
            http_client,
            state_file: dir.join("state.json"),
            cache_dir,
            app_handle: None,
            port,
            pair_limiter: Default::default(),
            mdns_name_tx: watch::channel(String::new()).0,
            sync_gen: Default::default(),
            peer_fetch_lock: Default::default(),
            failed_sync: Default::default(),
            retry: Default::default(),
            applying: Default::default(),
            shown: Default::default(),
            lost: Default::default(),
            save_lock: Default::default(),
        };
        let mut device = Self {
            rt,
            dir,
            server: None,
        };
        device.serve(listener);
        device
    }

    fn serve(&mut self, listener: tokio::net::TcpListener) {
        let app = peer_routes(self.rt.clone());
        self.server = Some(tokio::spawn(async move {
            let app = app.into_make_service_with_connect_info::<SocketAddr>();
            axum::serve(listener, app).await.unwrap();
        }));
    }

    fn go_offline(&mut self) {
        if let Some(server) = self.server.take() {
            server.abort();
        }
    }

    async fn go_online(&mut self) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", self.rt.port))
            .await
            .unwrap();
        self.serve(listener);
    }

    async fn id(&self) -> String {
        self.rt.inner.read().await.settings.device_id.clone()
    }

    fn file(&self, name: &str, bytes: &[u8]) -> String {
        let path = self.dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path.to_string_lossy().into_owned()
    }

    /// Picks a picture whose files are only on this device, as the app does.
    async fn pick(&self, id: &str, shade: u8, video: bool) -> Vec<Vec<u8>> {
        let picture = |width, height| {
            let mut bytes = std::io::Cursor::new(Vec::new());
            image::RgbImage::from_pixel(width, height, image::Rgb([shade; 3]))
                .write_to(&mut bytes, image::ImageFormat::Png)
                .unwrap();
            bytes.into_inner()
        };
        let (wide, tall) = (picture(16, 9), picture(9, 16));
        let mut clip = b"\0\0\0\x20ftypisom".to_vec();
        clip.resize(400_000, shade);

        let landscape = self.file(&format!("{id}-wide.png"), &wide);
        let portrait = self.file(&format!("{id}-tall.png"), &tall);
        let video = video.then(|| self.file(&format!("{id}.mp4"), &clip));
        let mut tall_clip = clip.clone();
        tall_clip.resize(500_000, shade);
        let portrait_video = video
            .is_some()
            .then(|| self.file(&format!("{id}-tall.mp4"), &tall_clip));
        let has_video = video.is_some();
        let item = WallpaperItem {
            id: id.to_string(),
            title: id.to_string(),
            author: "Test".to_string(),
            resolution: "4K".to_string(),
            category: "Test".to_string(),
            url: landscape.clone(),
            orientation: None,
            variants: Some(WallpaperVariants {
                landscape: Some(landscape),
                portrait: Some(portrait),
            }),
            dimensions: None,
            tags: Vec::new(),
            palette: Vec::new(),
            sha256: None,
            video,
            portrait_video,
            variations: Vec::new(),
            default_choice: None,
        };
        self.pick_item(item, true).await;
        let mut files = vec![wide, tall];
        if has_video {
            files.push(clip);
        }
        files
    }

    async fn pick_item(&self, item: WallpaperItem, sync: bool) {
        let active = self.rt.pick(item, "both".to_string(), sync, false).await;
        if sync {
            self.rt.broadcast_wallpaper(active).await;
        }
    }

    /// How the devices page shows another device: paired, to be paired again, or neither.
    async fn sees(&self, other: &Device) -> &'static str {
        let id = other.id().await;
        let peers = self.rt.snapshot().await.peers;
        match peers.iter().find(|p| p.device_id == id) {
            Some(p) if p.paired && p.needs_pairing => "both",
            Some(p) if p.paired => "paired",
            Some(p) if p.needs_pairing => "pair again",
            _ => "stranger",
        }
    }

    fn told(&self) -> Vec<PairingLost> {
        std::mem::take(&mut *self.rt.lost.lock().unwrap())
    }

    async fn active(&self) -> Option<String> {
        let guard = self.rt.inner.read().await;
        guard.active_wallpaper.as_ref().map(|w| w.item.id.clone())
    }

    async fn active_state(&self) -> ActiveWallpaperState {
        let guard = self.rt.inner.read().await;
        guard.active_wallpaper.clone().unwrap()
    }

    /// The bytes of each picture and video this device put on its screen.
    fn shown(&self) -> Vec<(Vec<u8>, Option<Vec<u8>>)> {
        let read = |path: &PathBuf| std::fs::read(path).unwrap();
        let shown = self.rt.shown.lock().unwrap();
        shown
            .iter()
            .map(|(still, video)| (read(still), video.as_ref().map(read)))
            .collect()
    }

    async fn wait_active(&self, id: &str) {
        let name = self.id().await;
        until(&format!("{name} has {id}"), async || {
            self.active().await.as_deref() == Some(id)
        })
        .await;
    }

    async fn wait_shown(&self, count: usize) {
        let name = self.id().await;
        until(&format!("{name} showed {count}"), async || {
            self.shown().len() >= count
        })
        .await;
    }
}

async fn until(what: &str, done: impl AsyncFn() -> bool) {
    let start = Instant::now();
    while !done().await {
        assert!(start.elapsed() < WAIT, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Long enough for anything still under way between the devices to arrive.
async fn settle() {
    tokio::time::sleep(Duration::from_millis(600)).await;
}

async fn pair(a: &Device, b: &Device) {
    let token = uuid::Uuid::new_v4().to_string();
    for (from, to) in [(a, b), (b, a)] {
        let record = PairedPeerRecord {
            device_id: to.id().await,
            name: to.id().await,
            platform: "test".to_string(),
            host: "127.0.0.1".to_string(),
            port: to.rt.port,
            token: token.clone(),
            paired_at_ms: 0,
            refused: false,
        };
        from.rt.inner.write().await.paired_peers.push(record);
    }
}

/// A – B – C, where A and C do not know each other.
async fn chain() -> [Device; 3] {
    let devices = [
        Device::new("A").await,
        Device::new("B").await,
        Device::new("C").await,
    ];
    pair(&devices[0], &devices[1]).await;
    pair(&devices[1], &devices[2]).await;
    devices
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pick_at_any_end_reaches_the_whole_chain_with_its_files() {
    let [a, b, c] = chain().await;

    let files = a.pick("from-a", 40, true).await;
    b.wait_shown(1).await;
    c.wait_shown(1).await;
    for device in [&b, &c] {
        let (still, video) = device.shown().remove(0);
        assert!(files[..2].contains(&still), "wrong picture");
        assert_eq!(video.as_ref(), Some(&files[2]), "wrong video");
    }
    {
        let guard = c.rt.inner.read().await;
        let active = guard.active_wallpaper.as_ref().unwrap();
        assert_eq!(active.source_device_name, "A");
        assert_eq!(active.via_device_id.as_deref(), Some("B"));
        // Pairing stays as it was.
        assert_eq!(guard.paired_peers.len(), 1);
    }

    let files = c.pick("from-c", 90, false).await;
    a.wait_shown(1).await;
    b.wait_shown(2).await;
    assert!(files.contains(&a.shown()[0].0));

    b.pick("from-b", 140, false).await;
    a.wait_shown(2).await;
    c.wait_shown(2).await;

    settle().await;
    for (device, times) in [(&a, 2), (&b, 2), (&c, 2)] {
        assert_eq!(device.active().await.as_deref(), Some("from-b"));
        assert_eq!(device.shown().len(), times, "shown more than once");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_triangle_does_not_echo() {
    let [a, b, c] = chain().await;
    pair(&a, &c).await;

    for (round, picker) in [&a, &b, &c].into_iter().enumerate() {
        let id = format!("round-{round}");
        picker.pick(&id, 30 + round as u8, false).await;
        for device in [&a, &b, &c] {
            device.wait_active(&id).await;
        }
        // The shared moment is up to 1.8 s away.
        tokio::time::sleep(Duration::from_millis(2300)).await;
    }
    for device in [&a, &b, &c] {
        device.rt.reconcile_with_peers().await;
    }
    settle().await;
    for device in [&a, &b, &c] {
        assert_eq!(
            device.shown().len(),
            2,
            "each shows the other two's picks once"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_was_offline_catches_up_after_the_first_one_left() {
    let [mut a, b, mut c] = chain().await;
    c.go_offline();

    let files = a.pick("missed", 60, true).await;
    b.wait_shown(1).await;
    // B keeps all files, also those only another kind of device needs.
    until("B kept all files", async || {
        let guard = b.rt.inner.read().await;
        let state = guard.active_wallpaper.clone().unwrap();
        drop(guard);
        let marker = |v: &Option<String>| v.clone().unwrap();
        let variants = state.item.variants.as_ref().unwrap();
        let tall_video = marker(&state.item.portrait_video);
        [marker(&variants.landscape), marker(&variants.portrait)]
            .iter()
            .all(|m| wallpaper::cached_image(&b.rt.cache_dir, "missed", m).is_some())
            && live::cached(&b.rt.cache_dir, "missed", &tall_video)
                .await
                .is_some()
    })
    .await;
    a.go_offline();
    assert_eq!(c.active().await, None);

    c.go_online().await;
    c.rt.reconcile_with_peers().await;
    c.wait_shown(1).await;
    let (still, video) = c.shown().remove(0);
    assert!(files[..2].contains(&still));
    assert_eq!(video.as_ref(), Some(&files[2]));

    // The other way round: B notices that A missed one.
    c.pick("missed-by-a", 70, false).await;
    b.wait_shown(2).await;
    a.go_online().await;
    b.rt.reconcile_with_peers().await;
    a.wait_active("missed-by-a").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn auto_apply_off_in_the_middle_still_passes_it_on() {
    let [a, b, c] = chain().await;
    b.rt.inner.write().await.settings.auto_apply = false;

    a.pick("quiet", 50, false).await;
    c.wait_shown(1).await;
    settle().await;
    assert_eq!(b.active().await.as_deref(), Some("quiet"));
    assert!(b.shown().is_empty(), "B must not change its own wallpaper");
}

#[tokio::test(flavor = "multi_thread")]
async fn older_picks_never_replace_newer_ones() {
    let [a, b, c] = chain().await;
    a.pick("old", 10, false).await;
    c.wait_active("old").await;
    let old = a.rt.inner.read().await.active_wallpaper.clone().unwrap();

    // C's clock is ten minutes ahead, and B then picks with the right time.
    c.pick("ahead", 20, false).await;
    a.wait_active("ahead").await;
    for device in [&a, &b, &c] {
        let mut guard = device.rt.inner.write().await;
        guard.active_wallpaper.as_mut().unwrap().timestamp += 600_000;
    }
    b.pick("newest", 30, false).await;
    a.wait_active("newest").await;
    c.wait_active("newest").await;

    let peers = a.rt.inner.read().await.paired_peers.clone();
    a.rt.push(&old, peers, false).await;
    for device in [&a, &b, &c] {
        device.rt.reconcile_with_peers().await;
    }
    settle().await;
    for device in [&a, &b, &c] {
        assert_eq!(device.active().await.as_deref(), Some("newest"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pick_for_one_device_stays_there() {
    let [a, b, _c] = chain().await;
    a.pick("shared", 10, false).await;
    b.wait_active("shared").await;
    let item = {
        let guard = b.rt.inner.read().await;
        let mut item = guard.active_wallpaper.clone().unwrap().item;
        item.id = "private".to_string();
        item
    };
    a.pick_item(item, false).await;
    for device in [&a, &b] {
        device.rt.reconcile_with_peers().await;
    }
    settle().await;
    assert_eq!(a.active().await.as_deref(), Some("private"));
    assert_eq!(b.active().await.as_deref(), Some("shared"));
}

/// Joins real devices as one more: pairs with the app on this computer, shares a picture
/// and a video that only it has, and reports what it receives until the time is up.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "Changes the wallpaper of real devices. Requires MFRAME_DEMO_PIN, _WIDE, _TALL"]
async fn joins_real_devices() {
    let env = |name: &str| std::env::var(format!("MFRAME_DEMO_{name}")).ok();
    let name = env("NAME").unwrap_or_else(|| "Test device".to_string());
    let id = name.to_lowercase().replace(' ', "-");
    let device = Device::new(&name).await;
    let paired: PairResponse = device
        .rt
        .http_client
        .post(format_peer_url("127.0.0.1", DEFAULT_PORT, "/pair"))
        .json(&PairRequest {
            pin: env("PIN").unwrap(),
            device_id: id.clone(),
            name,
            platform: "windows".to_string(),
            port: device.rt.port,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(paired.ok, "{}", paired.message);
    {
        let mut guard = device.rt.inner.write().await;
        guard.settings.device_id = id;
        guard.paired_peers.push(PairedPeerRecord {
            device_id: paired.device_id,
            name: paired.name,
            platform: paired.platform,
            host: "127.0.0.1".to_string(),
            port: DEFAULT_PORT,
            token: paired.token.unwrap(),
            paired_at_ms: now_ms(),
            refused: false,
        });
    }
    device.rt.reconcile_with_peers().await;

    // Without a picture this device only listens.
    if let (Some(wide), Some(tall)) = (env("WIDE"), env("TALL")) {
        let item = serde_json::json!({
            "id": format!("chain-demo-{}", now_ms()), "title": "Chain demo", "author": "MFrame",
            "resolution": "4K", "category": "Test", "url": wide, "video": env("VIDEO"),
            "variants": { "landscape": wide, "portrait": tall },
        });
        device
            .pick_item(serde_json::from_value(item).unwrap(), true)
            .await;
        println!("{} shared", now_ms());
    }

    let seconds = env("SECONDS").and_then(|s| s.parse().ok()).unwrap_or(60);
    let (start, mut last) = (Instant::now(), device.active().await);
    while start.elapsed() < Duration::from_secs(seconds) {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let now = device.active().await;
        if now != last {
            let guard = device.rt.inner.read().await;
            let state = guard.active_wallpaper.as_ref().unwrap();
            println!(
                "{} received '{}' picked on {}",
                now_ms(),
                state.item.title,
                state.source_device_name
            );
            for file in state
                .item
                .variants
                .iter()
                .flat_map(|v| [&v.landscape, &v.portrait])
                .chain([&state.item.video])
                .flatten()
            {
                println!("  file {file}");
            }
            drop(guard);
            last = now;
        }
    }
}

/// The phone got a new address on the Wi-Fi: the PC looks for it in the old place.
#[tokio::test]
async fn a_device_that_moved_is_found_again_when_it_calls() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    a.rt.inner.write().await.paired_peers[0].host = "127.0.0.9".to_string();
    a.pick("missed", 90, false).await;

    // A stranger does not move anyone.
    a.rt.note_address("wrong", "127.0.0.1".to_string()).await;
    assert_eq!(a.rt.inner.read().await.paired_peers[0].host, "127.0.0.9");

    b.rt.reconcile_with_peers().await;
    b.wait_active("missed").await;
    assert_eq!(a.rt.inner.read().await.paired_peers[0].host, "127.0.0.1");
}

/// The phone lost the pairing and nobody said so: the PC went on showing it as paired, and
/// wallpapers did not arrive.
#[tokio::test]
async fn a_refusal_shows_and_every_missed_wallpaper_is_reported() {
    let (pc, phone) = (Device::new("pc").await, Device::new("phone").await);
    pair(&pc, &phone).await;
    let kept = std::mem::take(&mut phone.rt.inner.write().await.paired_peers);

    for id in ["one", "two"] {
        pc.pick(id, 90, false).await;
        let told = pc.told();
        assert_eq!(told.len(), 1);
        assert_eq!(told[0].name, "phone");
        assert!(told[0].missed.is_some() && !told[0].removed);
        assert_eq!(pc.sees(&phone).await, "pair again");
    }
    // Looking for news every two minutes does not nag.
    pc.rt.reconcile_with_peers().await;
    assert!(pc.told().is_empty());
    let saved = load_persisted(&pc.rt.state_file);
    assert!(saved.paired_peers[0].refused);

    // A phone that knows the PC after all is simply paired again, and catches up.
    phone.rt.inner.write().await.paired_peers = kept;
    pc.rt.reconcile_with_peers().await;
    assert_eq!(pc.sees(&phone).await, "paired");
    phone.wait_active("two").await;
}

#[tokio::test]
async fn a_lost_pairing_is_noticed_without_picking_anything() {
    let (pc, phone) = (Device::new("pc").await, Device::new("phone").await);
    pair(&pc, &phone).await;
    // The answer with the new token never got to the phone.
    pc.rt.inner.write().await.paired_peers[0].token = "new".to_string();
    pc.rt.reconcile_with_peers().await;
    phone.rt.reconcile_with_peers().await;
    assert_eq!(pc.sees(&phone).await, "pair again");
    assert_eq!(phone.sees(&pc).await, "pair again");
    let told = pc.told();
    assert!(told.len() == 1 && told[0].missed.is_none());

    // Pairing again, as the app does it, clears it.
    pc.rt.keep_pairing_open().await;
    let pin = current_totp_pin(&pc.rt.inner.read().await.totp);
    let answer: PairResponse = phone
        .rt
        .http_client
        .post(format_peer_url("127.0.0.1", pc.rt.port, "/pair"))
        .json(&PairRequest {
            pin,
            device_id: phone.id().await,
            name: "phone".to_string(),
            platform: "test".to_string(),
            port: phone.rt.port,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pc.sees(&phone).await, "paired");
    {
        let mut guard = phone.rt.inner.write().await;
        guard.paired_peers[0].token = answer.token.unwrap();
    }
    phone.rt.reconcile_with_peers().await;
    assert_eq!(phone.sees(&pc).await, "paired");
    pc.pick("after", 90, false).await;
    phone.wait_active("after").await;
}

/// Another device has the old address of the phone now. Its refusal says nothing.
#[tokio::test]
async fn a_stranger_at_the_old_address_does_not_end_a_pairing() {
    let (pc, phone) = (Device::new("pc").await, Device::new("phone").await);
    let stranger = Device::new("stranger").await;
    pair(&pc, &phone).await;
    pc.rt.inner.write().await.paired_peers[0].port = stranger.rt.port;
    pc.pick("missed", 90, false).await;
    pc.rt.reconcile_with_peers().await;
    assert_eq!(pc.sees(&phone).await, "paired");
    assert!(pc.told().is_empty());
}

#[tokio::test]
async fn the_other_device_learns_that_a_pairing_ended() {
    let (pc, phone) = (Device::new("pc").await, Device::new("phone").await);
    pair(&pc, &phone).await;
    phone.rt.unpair("pc").await;
    until("the PC knows", async || {
        pc.sees(&phone).await == "pair again"
    })
    .await;
    assert_eq!(phone.sees(&pc).await, "stranger");
    let told = pc.told();
    assert!(told.len() == 1 && told[0].removed);

    // Someone without the token cannot end one.
    pair(&phone, &pc).await;
    let forged = phone
        .rt
        .http_client
        .post(format_peer_url("127.0.0.1", phone.rt.port, "/unpair"))
        .json(&UnpairRequest {
            token: "guess".to_string(),
        })
        .send()
        .await
        .unwrap();
    assert_eq!(forged.status().as_u16(), 401);
    assert_eq!(phone.sees(&pc).await, "paired");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_last_state_is_the_one_that_is_saved() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    for round in 0..40 {
        let mut saves = Vec::new();
        for n in 0..8 {
            a.rt.inner.write().await.paired_peers[0].token = format!("{round}-{n}");
            let rt = a.rt.clone();
            saves.push(tokio::spawn(async move { rt.persist().await }));
        }
        for save in saves {
            save.await.unwrap();
        }
        let saved = load_persisted(&a.rt.state_file);
        assert_eq!(saved.paired_peers.len(), 1, "round {round}");
        assert_eq!(saved.paired_peers[0].token, format!("{round}-7"));
    }
}

#[tokio::test]
async fn an_update_keeps_the_pairings_and_an_unreadable_file_is_kept() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    a.rt.persist().await;
    // As version 0.1.8 saved it.
    let raw = std::fs::read_to_string(&a.rt.state_file).unwrap();
    let mut old: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let peer = old["pairedPeers"][0].as_object_mut().unwrap();
    assert!(peer.remove("refused").is_some());
    std::fs::write(&a.rt.state_file, old.to_string()).unwrap();
    let loaded = load_persisted(&a.rt.state_file);
    assert_eq!(loaded.settings.device_id, "a");
    assert!(loaded.paired_peers.len() == 1 && !loaded.paired_peers[0].refused);

    std::fs::write(&a.rt.state_file, "{ half").unwrap();
    assert!(load_persisted(&a.rt.state_file).paired_peers.is_empty());
    let copy = a.rt.state_file.with_extension("unreadable.json");
    assert_eq!(std::fs::read_to_string(copy).unwrap(), "{ half");
}

/// A wallpaper from the internet that does not download, as when the network is down.
fn web_item(id: &str) -> WallpaperItem {
    serde_json::from_value(serde_json::json!({
        "id": id, "title": id, "url": format!("http://{id}.invalid/x.png")
    }))
    .unwrap()
}

async fn unapplied(device: &Device) -> Option<String> {
    device.rt.inner.read().await.unapplied.clone()
}

/// It counted as received, so it was never tried again and the old picture stayed.
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_download_is_tried_again_until_it_works() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    a.pick_item(web_item("web"), true).await;
    until("the first try fails", async || {
        b.rt.retry.lock().await.is_some()
    })
    .await;
    let key = b.active_state().await.key();
    assert_eq!(unapplied(&b).await.as_ref(), Some(&key));
    assert!(b.shown().is_empty());
    // Also after a restart.
    b.rt.persist().await;
    assert_eq!(load_persisted(&b.rt.state_file).unapplied, Some(key));

    // Not before its time, unless the user asks.
    let tries = async || b.rt.retry.lock().await.as_ref().map(|r| r.tries);
    b.rt.retry_unapplied(false).await;
    assert_eq!(tries().await, Some(1));
    b.rt.retry_unapplied(true).await;
    assert_eq!(tries().await, Some(2));

    // The network is back: the picture arrives in the cache as a download would leave it.
    std::fs::create_dir_all(&b.rt.cache_dir).unwrap();
    let name = wallpaper::cache_base_name("web", "http://web.invalid/x.png");
    std::fs::write(b.rt.cache_dir.join(format!("{name}-orig.png")), b"picture").unwrap();
    b.rt.retry.lock().await.as_mut().unwrap().at = Instant::now();
    b.rt.retry_unapplied(false).await;
    assert_eq!(b.shown().len(), 1);
    assert_eq!(unapplied(&b).await, None);
    assert!(b.rt.retry.lock().await.is_none());
    b.rt.retry_unapplied(true).await;
    assert_eq!(b.shown().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_wallpaper_takes_the_place_of_a_retry() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    a.pick_item(web_item("web"), true).await;
    until("the first try fails", async || {
        b.rt.retry.lock().await.is_some()
    })
    .await;
    a.pick("newer", 40, false).await;
    b.wait_shown(1).await;
    until("nothing is left to do", async || {
        unapplied(&b).await.is_none()
    })
    .await;

    // The same for one picked on the device itself.
    a.pick_item(web_item("web2"), true).await;
    b.wait_active("web2").await;
    b.pick_item(web_item("own"), false).await;
    assert_eq!(unapplied(&b).await, None);
}

/// The picture is there, but its video is not a video, so putting it on the screen fails.
#[tokio::test(flavor = "multi_thread")]
async fn a_wallpaper_that_could_not_be_set_is_tried_again() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    a.pick("scene", 50, true).await;
    b.wait_shown(1).await;
    until("applied", async || unapplied(&b).await.is_none()).await;
    // Fails now: the video is gone on both devices.
    let state = b.active_state().await;
    b.rt.inner.write().await.adopt(state);
    std::fs::remove_dir_all(b.rt.cache_dir.join("videos")).unwrap();
    let video = a.dir.join("scene.mp4");
    let kept = std::fs::read(&video).unwrap();
    std::fs::remove_file(&video).unwrap();
    b.rt.retry_unapplied(true).await;
    // Not `shown`, which reads the video that is gone.
    assert_eq!(b.rt.shown.lock().unwrap().len(), 1);
    assert!(unapplied(&b).await.is_some());

    std::fs::write(&video, kept).unwrap();
    b.rt.retry_unapplied(true).await;
    assert_eq!(b.shown().len(), 2);
    assert_eq!(unapplied(&b).await, None);
}

#[test]
fn tries_get_further_apart_and_end() {
    let start = Instant::now();
    let mut retry = Retry::after(None, "a".to_string(), start);
    let mut waits = vec![retry.at - start];
    for _ in 1..RETRY_TIMES {
        assert!(!retry.is_due(start) && retry.is_due(retry.at));
        retry = Retry::after(Some(&retry), "a".to_string(), start);
        waits.push(retry.at - start);
    }
    assert!(waits.is_sorted() && waits[1] == waits[0] * 2);
    assert_eq!(waits.last(), Some(&RETRY_AT_MOST));
    assert!(!retry.is_due(start + RETRY_AT_MOST * 2));
    assert_eq!(Retry::after(Some(&retry), "b".to_string(), start).tries, 1);
}

/// A device that left was shown as online, and every check as a success.
#[tokio::test(flavor = "multi_thread")]
async fn each_device_tells_how_it_went() {
    let (a, mut b) = (Device::new("a").await, Device::new("b").await);
    let c = Device::new("c").await;
    pair(&a, &b).await;
    pair(&a, &c).await;
    let online = async |id: &str| {
        let peers = a.rt.snapshot().await.peers;
        peers.iter().find(|p| p.device_id == id).unwrap().online
    };
    let report = a.rt.reconcile_with_peers().await;
    assert_eq!((report.answered.len(), report.silent.len()), (2, 0));
    assert!(online("b").await && online("c").await);

    b.go_offline();
    c.rt.inner.write().await.paired_peers.clear();
    a.pick("news", 60, false).await;
    assert!(!online("b").await);
    let state = a.active_state().await;
    let sent = a.rt.broadcast_wallpaper(state.clone()).await;
    let outcome = |id: &str| sent.iter().find(|d| d.device_id == id).unwrap().outcome;
    assert_eq!(outcome("b"), Outcome::Offline);
    assert_eq!(outcome("c"), Outcome::NeedsPairing);
    let report = a.rt.reconcile_with_peers().await;
    assert_eq!(
        (report.answered.len(), report.silent),
        (0, vec!["b".to_string()])
    );

    b.go_online().await;
    let report = a.rt.reconcile_with_peers().await;
    assert_eq!(report.answered, ["b"]);
    assert!(online("b").await);
    b.wait_active("news").await;
}

/// Answers as version 0.1.8 does: it names no protocol. Counts the wallpapers it was sent.
async fn old_device(status: StatusCode) -> (u16, Arc<AtomicUsize>) {
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    let app = Router::new()
        .route(
            "/state",
            get(|| async { Json(serde_json::json!({ "ok": true, "activeWallpaper": null })) }),
        )
        .route(
            "/sync",
            post(move || async move {
                seen.fetch_add(1, Ordering::Relaxed);
                (
                    status,
                    Json(serde_json::json!({ "ok": status.is_success() })),
                )
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await });
    (port, count)
}

fn private_item(id: &str) -> WallpaperItem {
    let mut item = web_item(id);
    item.tags = vec!["NSFW".to_string()];
    item
}

#[tokio::test(flavor = "multi_thread")]
async fn an_older_version_is_named_as_the_reason() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    let (port, seen) = old_device(StatusCode::BAD_REQUEST).await;
    a.rt.inner.write().await.paired_peers[0].port = port;
    a.pick("news", 70, false).await;
    let sent = a.rt.broadcast_wallpaper(a.active_state().await).await;
    assert_eq!(sent[0].outcome, Outcome::NeedsUpdate);
    assert_eq!(seen.load(Ordering::Relaxed), 2);

    // It takes ordinary wallpapers, but would pass on private ones, so it is not sent those.
    let (port, seen) = old_device(StatusCode::OK).await;
    a.rt.inner.write().await.paired_peers[0].port = port;
    let sent = a.rt.broadcast_wallpaper(a.active_state().await).await;
    assert_eq!(sent[0].outcome, Outcome::Synced);
    a.pick_item(private_item("secret"), true).await;
    a.rt.reconcile_with_peers().await;
    let sent = a.rt.broadcast_wallpaper(a.active_state().await).await;
    assert_eq!(sent[0].outcome, Outcome::NeedsUpdate);
    assert_eq!(seen.load(Ordering::Relaxed), 1);

    // Nor is it given one when it asks.
    let ask =
        a.rt.http_client
            .get(format_peer_url("127.0.0.1", a.rt.port, "/state"))
            .header(
                "x-peer-token",
                &a.rt.inner.read().await.paired_peers[0].token,
            );
    let old: StateResponse = ask
        .try_clone()
        .unwrap()
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(old.ok && old.active_wallpaper.is_none());
    let new = ask.header(PROTOCOL_HEADER, PROTOCOL).send().await.unwrap();
    let new: StateResponse = new.json().await.unwrap();
    assert_eq!(new.active_wallpaper.unwrap().item.id, "secret");
}

/// A private wallpaper goes to the devices it was sent to, and stops there.
#[tokio::test(flavor = "multi_thread")]
async fn a_private_wallpaper_is_not_passed_on() {
    let [a, b, c] = chain().await;
    a.pick("shared", 10, false).await;
    c.wait_active("shared").await;

    let mut item = a.active_state().await.item;
    item.id = "secret".to_string();
    item.tags = vec!["nsfw".to_string()];
    a.pick_item(item, true).await;
    b.wait_active("secret").await;
    // Paired only afterwards.
    let late = Device::new("late").await;
    pair(&a, &late).await;
    for _ in 0..2 {
        for device in [&a, &b, &c, &late] {
            device.rt.reconcile_with_peers().await;
        }
    }
    settle().await;
    assert_eq!(c.active().await.as_deref(), Some("shared"));
    assert_eq!(late.active().await, None);

    // C cannot fetch its file either, although B holds it.
    let version = b.active_state().await.timestamp;
    let token = c.rt.inner.read().await.paired_peers[0].token.clone();
    let file = format!("/wallpaper/active/{version}/default");
    let answer =
        c.rt.http_client
            .get(format_peer_url("127.0.0.1", b.rt.port, &file))
            .header("x-peer-token", token)
            .send()
            .await
            .unwrap();
    assert_eq!(answer.status().as_u16(), 404);

    // The next ordinary one reaches everybody again.
    a.pick("after", 20, false).await;
    c.wait_active("after").await;
    late.wait_active("after").await;
}

/// One that was picked, or arrived, before an update keeps to itself as well.
#[tokio::test(flavor = "multi_thread")]
async fn a_private_wallpaper_from_an_older_version_stays_here() {
    let (a, b) = (Device::new("a").await, Device::new("b").await);
    pair(&a, &b).await;
    a.pick_item(private_item("secret"), true).await;
    let mut old = a.active_state().await;
    old.only_for = None;
    let received = peer_files::received(old.clone(), "a");
    assert!(!received.may_reach("b"));
    a.rt.inner.write().await.active_wallpaper = Some(old);
    a.rt.persist().await;
    let loaded = load_persisted(&a.rt.state_file);
    assert!(!loaded.active_wallpaper.unwrap().may_reach("b"));
}

async fn try_pairing(host: &Device, pin: &str) -> (u16, PairResponse) {
    let answer = host
        .rt
        .http_client
        .post(format_peer_url("127.0.0.1", host.rt.port, "/pair"))
        .json(&PairRequest {
            pin: pin.to_string(),
            device_id: "guest".to_string(),
            name: "guest".to_string(),
            platform: "test".to_string(),
            port: 1,
        })
        .send()
        .await
        .unwrap();
    (answer.status().as_u16(), answer.json().await.unwrap())
}

#[tokio::test(flavor = "multi_thread")]
async fn pairing_needs_the_devices_page() {
    let pc = Device::new("pc").await;
    let pin = async || current_totp_pin(&pc.rt.inner.read().await.totp);
    let (status, answer) = try_pairing(&pc, &pin().await).await;
    assert_eq!(status, 403);
    assert!(answer.token.is_none() && answer.message.contains("Open Devices"));

    pc.rt.keep_pairing_open().await;
    let code = pin().await;
    let wrong = if code == "000000" { "111111" } else { "000000" };
    let (status, answer) = try_pairing(&pc, wrong).await;
    assert_eq!(status, 403);
    assert!(answer.message.contains("Wrong or expired"));
    assert_eq!(try_pairing(&pc, &code).await.0, 200);
    // The code has been used.
    assert_eq!(try_pairing(&pc, &code).await.0, 403);

    // The page was closed a while ago.
    pc.rt.inner.write().await.pairing_until = Some(Instant::now());
    assert_eq!(try_pairing(&pc, &pin().await).await.0, 403);
    // The pairing stays, whatever page is open.
    assert_eq!(pc.rt.inner.read().await.paired_peers.len(), 1);
}

/// Guesses sent at once must not overtake the count.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn many_guesses_at_once_count_too() {
    let pc = Device::new("pc").await;
    pc.rt.keep_pairing_open().await;
    let code = current_totp_pin(&pc.rt.inner.read().await.totp);
    let wrong = if code == "000000" { "111111" } else { "000000" };
    let guesses = (0..60).map(|_| {
        let (client, port) = (pc.rt.http_client.clone(), pc.rt.port);
        let body = serde_json::json!({
            "pin": wrong, "deviceId": "x", "name": "x", "platform": "test", "port": 1
        });
        tokio::spawn(async move {
            let url = format_peer_url("127.0.0.1", port, "/pair");
            client.post(url).json(&body).send().await.unwrap().status()
        })
    });
    let mut checked = 0;
    for guess in guesses.collect::<Vec<_>>() {
        checked += usize::from(guess.await.unwrap() == StatusCode::FORBIDDEN);
    }
    assert_eq!(checked, PAIR_MAX_FAILURES as usize);
}

#[test]
fn guesses_from_many_addresses_share_one_limit() {
    let mut limiter = PairRateLimiter::default();
    let start = Instant::now();
    let mut guesses = |at: Instant| {
        let mut count = 0;
        for host in 1..=250u8 {
            let ip = IpAddr::from([192, 168, 1, host]);
            while limiter.check_allowed(ip, at) {
                limiter.record_failure(ip, at);
                count += 1;
            }
        }
        count
    };
    assert_eq!(guesses(start), PAIR_MAX_FAILURES_OVERALL);
    assert_eq!(guesses(start + PAIR_WINDOW / 2), 0);
    // The owner is not kept out for longer than a minute.
    assert_eq!(guesses(start + PAIR_WINDOW), PAIR_MAX_FAILURES_OVERALL);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_taken_port_is_reported_until_it_is_free() {
    let mut device = Device::new("pc").await;
    device.go_offline();
    let other = loop {
        if let Ok(l) = std::net::TcpListener::bind(("0.0.0.0", device.rt.port)) {
            break l;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let server = tokio::spawn(serve_peers(device.rt.clone(), Duration::from_millis(50)));
    let problem = async || device.rt.snapshot().await.server_problem;
    until("it is reported", async || problem().await.is_some()).await;
    assert!(
        problem()
            .await
            .unwrap()
            .contains(&device.rt.port.to_string())
    );
    drop(other);
    until("it is over", async || problem().await.is_none()).await;
    let url = format_peer_url("127.0.0.1", device.rt.port, "/health");
    assert!(
        device
            .rt
            .http_client
            .get(url)
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    server.abort();
}

#[test]
fn the_log_names_no_wallpapers_or_places() {
    for (line, wanted) in [
        (
            "Superseded 'My secret' before apply",
            "Superseded '…' before apply",
        ),
        (
            "Failed: error sending request for url (http://a.b/secret.png)",
            "Failed: error sending request for url …",
        ),
        (
            "Could not read video 'D:\\secret pictures\\it's.mp4': gone",
            "Could not read video '…': gone",
        ),
        (
            "Bundled video not found: /store/secret.mp4",
            "Bundled video not found: …",
        ),
        ("Listening on port 47831", "Listening on port 47831"),
    ] {
        assert_eq!(loggable(line), wanted);
    }
}

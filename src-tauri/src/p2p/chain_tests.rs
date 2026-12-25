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
            shown: Default::default(),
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
        let active = self.rt.pick(item, "both".to_string(), sync).await;
        if sync {
            self.rt.broadcast_wallpaper(active).await;
        }
    }

    async fn active(&self) -> Option<String> {
        let guard = self.rt.inner.read().await;
        guard.active_wallpaper.as_ref().map(|w| w.item.id.clone())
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

    a.rt.push(&old, a.rt.inner.read().await.paired_peers.clone())
        .await;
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

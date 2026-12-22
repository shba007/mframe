import { createApp } from 'vue'
import { createPinia } from 'pinia'

import App from './App.vue'
import router from './router'
import { isTauriRuntime } from './services/native'
import './style.css'

// Tauri already bundles frontend assets locally; unregister any stale PWA
// service worker left behind by older installs so updates take effect immediately.
if (isTauriRuntime() && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.getRegistrations().then((registrations) => {
    for (const registration of registrations) {
      void registration.unregister()
    }
  })
  if ('caches' in window) {
    void caches.keys().then((keys) => {
      for (const key of keys) {
        void caches.delete(key)
      }
    })
  }
}

const app = createApp(App)

app.use(createPinia())
app.use(router)

app.mount('#app')
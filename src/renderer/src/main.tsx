import './index.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { Toaster } from '@/components/ui/sonner'
import { usePreferencesStore } from '@/store/preferencesStore'

function render(): void {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
      <Toaster position="top-right" />
    </StrictMode>,
  )
}

// Loaded first so the window never opens in one language and switches to another.
usePreferencesStore
  .getState()
  .loadPreferences()
  .catch((error: unknown) => console.error('[preferences] Using the defaults:', error))
  .finally(render)

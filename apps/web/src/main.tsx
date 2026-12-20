// Turns off a check of zod that the Content Security Policy forbids; see vite.config.ts for where it is bundled.
import './lib/zod-setup.ts'
// Inter, bundled with BlockNote (SIL Open Font License 1.1): one typeface for the whole app, without a network request.
import '@blocknote/core/fonts/inter.css'
import '@mantine/core/styles.css'
import '@mantine/notifications/styles.css'
import './styles/app.css'
import './i18n/index.ts'
import './print/index.ts'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

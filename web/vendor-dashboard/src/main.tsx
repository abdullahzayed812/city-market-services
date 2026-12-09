import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './i18n'
import App from './App.tsx'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LanguageProvider } from './components/LanguageProvider.tsx'
import { AuthProvider } from './components/AuthProvider.tsx'
import { webAppExperience } from './lib/appExperience'

// App Experience (MEM P1-18.9): load the app config (≤ 2 s, then cached or NORMAL)
void webAppExperience.start()

const queryClient = new QueryClient()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <AuthProvider>
          <App />
        </AuthProvider>
      </LanguageProvider>
    </QueryClientProvider>
  </StrictMode>,
)

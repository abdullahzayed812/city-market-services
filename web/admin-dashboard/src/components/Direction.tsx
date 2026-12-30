import { useEffect, useState, type ReactNode } from 'react'
import { DirectionProvider } from '@radix-ui/react-direction'
import i18n from '@/i18n'

// Radix (tabs, selects, menus) renders left-to-right unless told otherwise: follow the language
export function Direction({ children }: { children: ReactNode }) {
  const [dir, setDir] = useState(i18n.dir())
  useEffect(() => {
    const update = () => setDir(i18n.dir())
    i18n.on('languageChanged', update)
    return () => i18n.off('languageChanged', update)
  }, [])
  return <DirectionProvider dir={dir}>{children}</DirectionProvider>
}

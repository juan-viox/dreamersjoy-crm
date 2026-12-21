'use client'

import { createContext, useContext, useEffect, useState, useCallback } from 'react'

type Theme = 'dark' | 'light'

interface ThemeContextValue {
  theme: Theme
  toggleTheme: () => void
  setTheme: (theme: Theme) => void
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined)

const STORAGE_KEY = 'viox-crm-theme'

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>('dark')

  // Read saved theme on mount. localStorage is unavailable during SSR, so this
  // must run in an effect rather than a lazy useState initializer.
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY) as Theme | null
      if (saved === 'light' || saved === 'dark') {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing theme from localStorage on mount; cannot read storage during SSR
        setThemeState(saved)
        document.documentElement.setAttribute('data-theme', saved)
      } else {
        // Default to dark
        document.documentElement.setAttribute('data-theme', 'dark')
      }
    } catch {
      document.documentElement.setAttribute('data-theme', 'dark')
    }
  }, [])

  const setTheme = useCallback((newTheme: Theme) => {
    setThemeState(newTheme)
    document.documentElement.setAttribute('data-theme', newTheme)
    try {
      localStorage.setItem(STORAGE_KEY, newTheme)
    } catch {
      // localStorage may be unavailable
    }
  }, [])

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'dark' ? 'light' : 'dark')
  }, [theme, setTheme])

  // The context is provided unconditionally. An earlier version returned bare
  // children until a mount effect had run, which left every child rendering
  // outside the provider on the server and on the first client pass — any
  // useTheme() caller in that pass threw. The flash of the wrong theme is
  // already prevented by the inline script in app/layout.tsx, which sets
  // data-theme from localStorage before first paint.
  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  )
}

export function useTheme() {
  const context = useContext(ThemeContext)
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider')
  }
  return context
}

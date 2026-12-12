import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { Platform } from 'react-native';
import { lightTheme, darkTheme, ThemeColors } from '@repo/design-tokens';
import { loadThemeMode, readThemeModeSync, saveThemeMode } from '../services/appStorage';

interface ThemeContextType {
  isDarkMode: boolean;
  theme: ThemeColors;
  toggleTheme: () => void;
  setThemeMode: (dark: boolean) => void;
}

const ThemeContext = createContext<ThemeContextType | null>(null);

export const ThemeProvider: React.FC<{
  children: React.ReactNode;
  initialDark?: boolean;
}> = ({ children, initialDark = false }) => {
  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => readThemeModeSync(initialDark));

  useEffect(() => {
    let active = true;
    loadThemeMode().then((saved) => {
      if (active && saved !== null) {
        setIsDarkMode(saved);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', isDarkMode ? 'dark' : 'light');
    }
  }, [isDarkMode]);

  const toggleTheme = useCallback(() => {
    setIsDarkMode((prev) => {
      const next = !prev;
      void saveThemeMode(next);
      return next;
    });
  }, []);

  const setThemeMode = useCallback((dark: boolean) => {
    setIsDarkMode(dark);
    void saveThemeMode(dark);
  }, []);

  const theme = isDarkMode ? darkTheme : lightTheme;

  const value: ThemeContextType = {
    isDarkMode,
    theme,
    toggleTheme,
    setThemeMode,
  };

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export const useAppTheme = (): ThemeContextType => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useAppTheme must be used within a ThemeProvider');
  }
  return context;
};

export const useTheme = useAppTheme;

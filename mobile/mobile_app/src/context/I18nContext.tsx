import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  translations,
  formatTranslation,
  LanguageCode,
  TranslationKey,
} from '../constants/translations';
import {
  loadLanguageCode,
  readLanguageCodeSync,
  saveLanguageCode,
} from '../services/appStorage';

interface I18nContextType {
  currentLang: LanguageCode;
  setLang: (lang: LanguageCode) => void;
  toggleLang: () => void;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextType | null>(null);

export const I18nProvider: React.FC<{
  children: React.ReactNode;
  initialLang?: LanguageCode;
}> = ({ children, initialLang = 'vi' }) => {
  const [currentLang, setCurrentLang] = useState<LanguageCode>(() =>
    readLanguageCodeSync(initialLang)
  );

  useEffect(() => {
    let active = true;
    loadLanguageCode().then((saved) => {
      if (active && saved !== null) {
        setCurrentLang(saved);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const setLang = useCallback((lang: LanguageCode) => {
    setCurrentLang(lang);
    void saveLanguageCode(lang);
  }, []);

  const toggleLang = useCallback(() => {
    setCurrentLang((prev) => {
      const next: LanguageCode = prev === 'vi' ? 'en' : 'vi';
      void saveLanguageCode(next);
      return next;
    });
  }, []);

  const t = useCallback(
    (key: TranslationKey, params: Record<string, string | number> = {}): string => {
      const dict = translations[currentLang];
      const template = dict[key] || translations.vi[key] || key;
      return formatTranslation(template, params);
    },
    [currentLang]
  );

  const value: I18nContextType = {
    currentLang,
    setLang,
    toggleLang,
    t,
  };

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export const useI18n = (): I18nContextType => {
  const context = useContext(I18nContext);
  if (!context) {
    return {
      currentLang: 'vi',
      setLang: () => {},
      toggleLang: () => {},
      t: (key: TranslationKey, params: Record<string, string | number> = {}) => {
        const template = translations.vi[key] || key;
        return formatTranslation(template, params);
      },
    };
  }
  return context;
};

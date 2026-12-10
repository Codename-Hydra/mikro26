"use client";

import React, { createContext, useContext, useEffect, useState } from "react";
import { Toasty } from "@cloudflare/kumo";

type ThemeMode = "light" | "dark";

interface ThemeContextValue {
  mode: ThemeMode;
  toggleMode: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  mode: "light",
  toggleMode: () => {},
});

export function useThemeMode(): ThemeContextValue {
  return useContext(ThemeContext);
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>("light");

  useEffect(() => {
    const saved = window.localStorage.getItem("kumo-theme-mode");
    const preferred: ThemeMode =
      saved === "dark" || saved === "light"
        ? saved
        : window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
    setMode(preferred);
    document.documentElement.setAttribute("data-mode", preferred);
    document.documentElement.style.colorScheme = preferred;
  }, []);

  const toggleMode = () => {
    setMode((prev) => {
      const next: ThemeMode = prev === "light" ? "dark" : "light";
      window.localStorage.setItem("kumo-theme-mode", next);
      document.documentElement.setAttribute("data-mode", next);
      document.documentElement.style.colorScheme = next;
      return next;
    });
  };

  return (
    <ThemeContext.Provider value={{ mode, toggleMode }}>
      <Toasty>{children}</Toasty>
    </ThemeContext.Provider>
  );
}

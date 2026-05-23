import type { Config } from "tailwindcss";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "Segoe UI", "Arial"]
      },
      colors: {
        ink: "#07111f",
        steel: "#334155",
        platinum: "#f8fafc",
        signal: "#f97316",
        success: "#12b981"
      }
    }
  },
  plugins: []
} satisfies Config;

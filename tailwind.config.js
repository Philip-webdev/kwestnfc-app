/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./src/**/*.{js,ts,jsx,tsx}",
    "./pages/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        border: "var(--border, #e5e7eb)",
        input: "var(--input, #fff)",
        ring: "var(--ring, #3f3f4f)",
        background: "var(--background, #fff)",
        foreground: "var(--foreground, #1f2937)",
        primary: "var(--primary, #3d9a2f)",
        secondary: "var(--secondary, #8ede4c)",
        muted: "var(--muted, #586b62)",
        accent: "var(--accent, #d7e3d2)",
        dark: "var(--dark, #0d1a0f)",
        light: "var(--light, #eef7ea)",
        card: "var(--card, #fff)",
        destructive: {
          DEFAULT: "var(--destructive, #ef4444)",
          100: "var(--destructive-100, #fca5a5)",
          200: "var(--destructive-200, #f87171)",
        },
      },
    },
  },
  plugins: [],
}

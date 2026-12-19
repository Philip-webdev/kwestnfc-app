/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  outputFileTracingRoot: __dirname,
  // allow the phone / other devices on the LAN to use the dev server
  allowedDevOrigins: ['100.114.197.68', 'localhost', '127.0.0.1'],
  images: {
    remotePatterns: [],
  },
  // Static export for the Capacitor Android app: `set NEXT_EXPORT=1&& next build`
  ...(process.env.NEXT_EXPORT === '1' ? { output: 'export' } : {}),
}

module.exports = nextConfig

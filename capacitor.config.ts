import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'com.kwestpay.reader',
  appName: 'KwestPay',
  webDir: 'out',
  android: {
    allowMixedContent: true,
  },
}

export default config

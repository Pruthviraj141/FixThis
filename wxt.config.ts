import { defineConfig } from 'wxt';
import cloud from './utils/cloud-config.json';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'FixThis',
    ...(cloud.origin ? { optional_host_permissions: [cloud.origin + '/*'] } : {}),
    minimum_chrome_version: '118',
    permissions: ['activeTab', 'scripting', 'sidePanel', 'storage', 'debugger'],
    action: { default_title: 'Open FixThis' },
    commands: {
      'select-element': {
        suggested_key: { default: 'Alt+Shift+F', mac: 'Alt+Shift+F' },
        description: 'Select an element with FixThis',
      },
    },
  },
});

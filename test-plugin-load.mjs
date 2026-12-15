import { Cordis } from '@deepseek-ai/cordis';
import ChromeEyeToolsPlugin from '/mnt/d/ai/chrome-eye/plugins/chrome-eye-tools/index.js';

const cordis = new Cordis();
const plugin = new ChromeEyeToolsPlugin({});
try {
  plugin.apply(cordis);
  console.log('Plugin applied successfully');
  console.log('tools type:', typeof cordis.tools);
  console.log('tools.register type:', typeof cordis.tools?.register);
} catch (e) {
  console.error('Error applying plugin:', e.message);
  console.error(e.stack);
}

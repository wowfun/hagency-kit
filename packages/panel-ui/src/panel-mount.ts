import { createMcpAppClient } from './mcp-app-client.js';
import { PanelApp } from './panel-entry.js';

const mount = typeof document !== 'undefined' ? document.getElementById('app') : null;
if (mount) {
  PanelApp(
    mount,
    createMcpAppClient(
      { name: 'Hagency Extra Harness Workbench', version: '0.1.0' },
      { autoResize: false },
    ),
  );
}

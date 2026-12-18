/** @type {import('dependency-cruiser').IConfiguration} */
const L0 = '^src/core/';
const L1 = '^src/adapters/';
const L2 = '^src/control-plane/';
const L3 = '^src/runtime/';
const FEISHU_ADAPTER = '^src/adapters/feishu\\.ts$';
const CALENDAR_ADAPTERS = '^src/adapters/(?:console|local)-calendar\\.ts$';
// Resolved from node_modules, or the bare name if the package cannot be resolved.
const FEISHU_SDK = '(^|/)node_modules/@larksuiteoapi/|^@larksuiteoapi/';

export default {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies are forbidden. Fix: extract shared types/logic into a lower layer.',
      from: {},
      to: {circular: true},
    },
    {
      name: 'layer-l0-core-no-upward-import',
      severity: 'error',
      comment: 'L0 (src/core) must stay pure and must not import L1/L2/L3 modules.',
      from: {path: L0},
      to: {path: [L1, L2, L3]},
    },
    {
      name: 'layer-l1-adapters-no-upward-import',
      severity: 'error',
      comment: 'L1 (src/adapters) must not import L2/L3 modules.',
      from: {path: L1},
      to: {path: [L2, L3]},
    },
    {
      name: 'layer-l2-control-plane-no-upward-import',
      severity: 'error',
      comment: 'L2 (src/control-plane) must not import L3 (src/runtime) modules.',
      from: {path: L2},
      to: {path: L3},
    },
    {
      name: 'control-plane-no-calendar-adapter',
      severity: 'error',
      comment:
        'The control plane reaches the local calendar only through the ports in src/core. The runtime wires the ' +
        'Console calendar, so the replanning agent cannot reach owner edits, deletion or locks.',
      from: {path: L2},
      to: {path: CALENDAR_ADAPTERS},
    },
    {
      name: 'feishu-adapter-only-from-feishu-entry',
      severity: 'error',
      comment:
        'Feishu is an optional channel. Core, other adapters, the planning control plane and the Console use the ' +
        'channel-neutral planning contract. Only the Feishu entry wires in the Feishu adapter.',
      from: {path: '^src/', pathNot: '^src/runtime/feishu-server\\.ts$'},
      to: {path: FEISHU_ADAPTER},
    },
    {
      name: 'feishu-sdk-only-in-feishu-adapter',
      severity: 'error',
      comment: 'Only the Feishu adapter may import the Feishu SDK.',
      from: {path: '^src/', pathNot: FEISHU_ADAPTER},
      to: {path: FEISHU_SDK},
    },
    {
      name: 'server-no-web-import',
      severity: 'error',
      comment: 'Server layers must not import frontend modules under src/web/.',
      from: {path: '^src/(?:core|adapters|control-plane|runtime)/'},
      to: {path: '^src/web/'},
    },
    {
      name: 'web-only-imports-contracts',
      severity: 'error',
      from: {path: '^src/web/'},
      to: {path: '^src/(?!web/|core/console-contracts\\.ts$)'},
    },
    {
      name: 'web-no-node-builtins',
      severity: 'error',
      comment: 'Browser modules under src/web/ must not import Node built-in modules.',
      from: {path: '^src/web/'},
      to: {dependencyTypes: ['core']},
    },
  ],
  options: {
    tsPreCompilationDeps: true,
    exclude: {
      path: ['^dist/', '^src/web/dist/'],
    },
    doNotFollow: {
      path: ['node_modules', '^dist/', '^src/web/dist/'],
    },
    tsConfig: {
      fileName: 'tsconfig.json',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
      extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'],
    },
  },
};

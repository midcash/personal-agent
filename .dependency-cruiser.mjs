/** @type {import('dependency-cruiser').IConfiguration} */
const L0 = '^src/core/';
const L1 = '^src/adapters/';
const L2 = '^src/control-plane/';
const L3 = '^src/runtime/';
const CALENDAR_ADAPTERS = '^src/adapters/(?:local|console)-calendar\\.ts$';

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
        'L2 (src/control-plane) must only access calendars through L0 ports, never directly via L1 calendar adapters.',
      from: {path: L2},
      to: {path: CALENDAR_ADAPTERS},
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

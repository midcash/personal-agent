/** @type {import('dependency-cruiser').IConfiguration} */
const L0 = '^durable_mvp/(?:calendar-time|env|documents)\\.ts$';
const L1 = '^durable_mvp/(?:personal-store|models)\\.ts$';
const L2 = '^durable_mvp/(?:calendar|web-tools|ego-tool)\\.ts$';
const L3 = '^durable_mvp/(?:agent|http|server)\\.ts$';

export default {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies are forbidden. Fix: break the import cycle by moving shared logic to a lower layer.',
      from: {},
      to: {circular: true},
    },
    {
      name: 'layer-l0-no-upward-import',
      severity: 'error',
      comment: 'L0 foundation modules must not import L1/L2/L3 modules. Fix: keep L0 (calendar-time, env, documents) independent of higher layers.',
      from: {path: L0},
      to: {path: [L1, L2, L3]},
    },
    {
      name: 'layer-l1-no-upward-import',
      severity: 'error',
      comment: 'L1 store/model modules must not import L2/L3 modules. Fix: move shared logic to L0/L1 or invert the dependency.',
      from: {path: L1},
      to: {path: [L2, L3]},
    },
    {
      name: 'layer-l2-no-upward-import',
      severity: 'error',
      comment: 'L2 tool modules must not import L3 orchestration/host modules. Fix: move shared logic to L0/L1/L2 or pass dependencies from L3.',
      from: {path: L2},
      to: {path: L3},
    },
    {
      name: 'server-no-web-import',
      severity: 'error',
      comment: 'Server modules in durable_mvp/*.ts must not import browser modules in durable_mvp/web/. Fix: keep server runtime decoupled from frontend code.',
      from: {path: '^durable_mvp/[^/]+\\.ts$'},
      to: {path: '^durable_mvp/web/'},
    },
    {
      name: 'web-no-node-builtins',
      severity: 'error',
      comment: 'Browser modules in durable_mvp/web/ must not import Node built-in modules. Fix: remove node:* imports from durable_mvp/web/.',
      from: {path: '^durable_mvp/web/'},
      to: {dependencyTypes: ['core']},
    },
    {
      name: 'web-no-outside-local-import',
      severity: 'error',
      comment: 'Browser modules in durable_mvp/web/ may only import local modules within durable_mvp/web/. Fix: restrict frontend relative imports to durable_mvp/web/.',
      from: {path: '^durable_mvp/web/'},
      to: {
        dependencyTypes: ['local'],
        pathNot: '^durable_mvp/web/',
      },
    },
  ],
  options: {
    tsPreCompilationDeps: true,
    exclude: {
      path: ['^durable_mvp/dist/'],
    },
    doNotFollow: {
      path: ['node_modules', '^durable_mvp/dist/'],
    },
    tsConfig: {
      fileName: 'tsconfig.json',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
      extensions: ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'],
    },
  },
};

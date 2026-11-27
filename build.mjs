// Bundles each handler into its own small zip-ready file. The AWS SDK v3 ships with the
// Node.js 22 Lambda runtime, so it is marked external to keep bundles (and cold starts) small.
import { build } from 'esbuild';

const handlers = ['ingest', 'enrich', 'query'];

await Promise.all(
  handlers.map((name) =>
    build({
      entryPoints: [`src/handlers/${name}.ts`],
      outfile: `dist/${name}/index.js`,
      bundle: true,
      minify: true,
      sourcemap: true,
      platform: 'node',
      target: 'node22',
      external: ['@aws-sdk/*'],
    }),
  ),
);
console.log(`built ${handlers.join(', ')}`);

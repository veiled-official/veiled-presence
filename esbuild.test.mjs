import esbuild from 'esbuild';

await esbuild.build({
	entryPoints: ['src/transport.test.ts'],
	bundle: true,
	format: 'cjs',
	platform: 'node',
	outfile: 'dist-test/transport.test.cjs',
	sourcemap: true,
});

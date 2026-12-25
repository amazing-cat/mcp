// Test runner only; not included in the npm package. Never uses production secrets.
import {runStdio} from '../src/cli.js';
await runStdio({url:process.env.TEST_MCP_URL,token:'fixture-only',timeoutMs:1000});

import { startScenarioServer } from './server.js';
const p=Number(process.argv[process.argv.indexOf('--port')+1])||Number(process.env.PORT)||14600;
const s=await startScenarioServer({port:p}); console.log(`scenarios-playground listening at ${s.url}`);
process.on('SIGINT',()=>s.close().then(()=>process.exit(0)));

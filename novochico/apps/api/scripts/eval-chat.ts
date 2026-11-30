/**
 * `npm run eval:chat`: avaliação do agente com a IA de verdade (Anexo D). Roda as conversas contra o
 * prompt montado com as regras fixas e as instruções iniciais, sem banco e sem abrir chamado. Gasta
 * cota do Gemini, então fica fora de `npm test`. O painel roda os mesmos cenários contra o rascunho.
 *
 * Uso: `npm run eval:chat` ou `npm run eval:chat -- 3 15` para rodar só alguns cenários.
 */
import { loadConfigFromProcess } from '../src/config';
import { INITIAL_INSTRUCTIONS } from '../src/db/seed/initial-instructions';
import { createLlmFromConfig } from '../src/modules/chat';
import { runScenario, SCENARIOS } from '../src/modules/chat/evaluation';

const config = loadConfigFromProcess();
const { llm, summaryLlm } = createLlmFromConfig(config.ai);
if (config.ai.provider !== 'gemini' || !llm || !summaryLlm) {
  console.error('A avaliação precisa do Gemini: defina AI_PROVIDER=gemini e GEMINI_API_KEY.');
  process.exit(1);
}

const only = process.argv.slice(2);
const chosen = only.length > 0 ? SCENARIOS.filter((s) => only.includes(s.id)) : SCENARIOS;
const signal = new AbortController().signal;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
for (const scenario of chosen) {
  try {
    const { problems, replies } = await runScenario(scenario, {
      llm,
      summaryLlm,
      instructions: INITIAL_INSTRUCTIONS,
      signal,
    });
    if (problems.length === 0) {
      console.log(`OK     ${scenario.id}: ${scenario.name}`);
    } else {
      failed += 1;
      console.log(`FALHOU ${scenario.id}: ${scenario.name}`);
      for (const problem of problems) console.log(`         - ${problem}`);
      replies.forEach((reply, index) => {
        console.log(`         [${index + 1}] ${reply.replace(/\s+/g, ' ').slice(0, 280)}`);
      });
    }
  } catch (error) {
    failed += 1;
    console.log(
      `ERRO   ${scenario.id}: ${scenario.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await sleep(800);
}

console.log(`\n${chosen.length - failed} de ${chosen.length} cenários passaram.`);
process.exit(failed === 0 ? 0 : 1);

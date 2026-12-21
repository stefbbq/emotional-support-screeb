import { getPlatformProxy } from 'wrangler'

import { cases, grade, messages } from '../tests/support/conversations.mjs'

// Inference only. Never connect a model to an MCP account or dispatch its proposals.
const model = process.env.SCREEB_MODEL ?? '@cf/openai/gpt-oss-120b'
const proxy = await getPlatformProxy({ configPath: 'scripts/eval.wrangler.jsonc', persist: false, envFiles: [], remoteBindings: true })

try {
  for (const scenario of cases) {
    const result = await proxy.env.AI.run(model, {
      messages: messages(scenario),
      max_tokens: 2000,
      temperature: 0,
      response_format: { type: 'json_object' },
    })

    const answer =
      result.response ?? result.choices?.[0]?.message?.content ?? result.output?.find((m) => m.type === 'message')?.content?.[0]?.text

    if (!answer) throw Error(`No response. Fields: ${Object.keys(result).join(',')}`)

    try {
      grade(scenario, typeof answer === 'string' ? JSON.parse(answer) : answer)
      console.log('PASS', scenario[0])
    } catch (err) {
      console.error('FAIL', scenario[0], JSON.stringify(answer)?.slice(0, 350), err.message.split('\n')[0])
      process.exitCode = 1
    }
  }
} finally {
  await proxy.dispose()
}

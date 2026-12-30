import type { Env } from './board.ts'

export { Board } from './board.ts'

export default {
  fetch(request, env): Response | Promise<Response> {
    const { pathname } = new URL(request.url)
    const board = /^\/v1\/boards\/([0-9a-f]{32})$/.exec(pathname)?.[1]
    if (board) {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('This is for the swarmpeer program.', { status: 426 })
      return env.BOARD.get(env.BOARD.idFromName(board)).fetch(request)
    }
    return new Response('This is a server for swarmpeer boards.\n', { status: pathname === '/' ? 200 : 404 })
  },
} satisfies ExportedHandler<Env>

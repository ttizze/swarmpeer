import { createHash } from 'node:crypto'
import type { FromServer, Post, ToServer } from '../src/wire.ts'

export const randomId = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex')

/** Somebody's computer, as far as the server can tell: it keeps what it got and repeats what was not confirmed. */
export class Person {
  readonly secret = randomId()
  readonly id = createHash('sha256').update(this.secret).digest('hex').slice(0, 32)
  readonly name: string
  /** Every post that this computer knows, in the order in which it learned of them. */
  readonly known: { n: number; id: string }[] = []
  readonly outbox: string[] = []
  readonly heard: FromServer[] = []
  after = 0
  welcome = false
  /** Whether it knows that it is not on the board, so that it can use an invitation. */
  out = true
  members: string[] = []
  /** How it begins the next connection, unless it says hello. */
  begin?: ToServer

  constructor(name: string) { this.name = name }

  creates(token = '') { this.begin = { Create: { secret: this.secret, token } } }
  /** What it wanted to say before it was taken off the board is not said any more after a return. */
  joins(invite: string) {
    this.begin = { Join: { invite, secret: this.secret } }
    this.outbox.length = 0
  }

  /** What this computer says first on a new connection. */
  first(): ToServer {
    this.welcome = false
    return this.begin ?? { Hello: { secret: this.secret, after: this.after } }
  }

  /** Take a message and return what this computer answers. */
  take(m: FromServer): ToServer[] {
    this.heard.push(m)
    if ('Joined' in m) {
      this.begin = undefined
      this.out = false
    }
    if ('Welcome' in m) {
      this.begin = undefined
      this.welcome = true
      this.out = false
      this.members = m.Welcome.members
      return this.next()
    }
    if ('Members' in m) this.members = m.Members.members
    if ('Refused' in m && !['BadMessage', 'TooMany'].includes(m.Refused.why)) {
      this.out = true
      // An invitation that does not work is given up.
      if (this.begin?.Join) this.begin = undefined
    }
    if ('Posts' in m) {
      for (const post of m.Posts.posts) this.learn(post)
      this.after = Math.max(this.after, m.Posts.posts.at(-1)!.n)
      return [{ Ack: { n: this.after } }]
    }
    if ('Accepted' in m && this.outbox[0] === m.Accepted.id) {
      this.learn(m.Accepted)
      if (m.Accepted.n === this.after + 1) this.after++
      this.outbox.shift()
      return this.next()
    }
    return []
  }

  next(): ToServer[] {
    const id = this.outbox[0]
    return id && this.welcome ? [{ Post: { id, box: `box-${id}` } }] : []
  }

  private learn({ n, id }: Pick<Post, 'n' | 'id'>) {
    if (!this.known.some((p) => p.id === id)) this.known.push({ n, id })
  }
}

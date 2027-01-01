import { DurableObject } from 'cloudflare:workers'
import { type FromServer, type Post, type Refusal, type ToServer, isBox, isCount, isId, isText } from './wire.ts'

type Env = {
  /** Limits new boards for each address. Not every place that runs this has it. */
  CREATIONS?: RateLimit
  /** If set, only those who know it can create boards here. */
  CREATE_TOKEN?: string
  /** Operator-verified creation records, keyed by the name passed to getByName. Never supplied by a client. */
  LEGACY_CREATORS?: Record<string, string>
}

const DAY = 86_400_000
export const LIMITS = {
  /** Of an encrypted post, in characters. A text of 64 KB can become so long, because JSON writes some letters with six. */
  box: 600_000,
  /** Of what an invitation has for a new member. */
  welcome: 4000,
  members: 20,
  /** Active codes. Beyond that, the oldest ones go. */
  invites: 20,
  /** For how long an invitation can be used, in milliseconds. */
  invited: DAY,
  /** Of all posts of a board together. Beyond that, the oldest ones go. */
  characters: 1_000_000_000,
  /** What each post takes besides its box. */
  row: 200,
  /** For how long a board stays that nobody connects to, in milliseconds. */
  unused: 180 * DAY,
  /** Posts are handed out in pages. */
  page: 100,
  pageCharacters: 1_000_000,
}

/**
 * What is known about a connection. It is kept with the connection while this object sleeps. `sent` and `acked`
 * are the last posts that went out there, and that have arrived.
 */
type Peer = { presence?: boolean; ip: string; member: string; sent: number; acked: number }

// Zero means exhausted, -1 means unlimited. Claims allow retries after a lost Join reply.
const invitations = `
  CREATE TABLE invites(id TEXT PRIMARY KEY, issuer TEXT NOT NULL, until INTEGER NOT NULL, box TEXT NOT NULL, remaining INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE claims(invite TEXT REFERENCES invites(id) ON DELETE CASCADE, member TEXT NOT NULL, PRIMARY KEY(invite, member));
`

type Stored = { creator: string; member_can_invite: number; last: number; characters: number }
type Member = { last_id: string; last_n: number }

/** A connection that was closed here stays in the list until the other side hears of it. */
const isOpen = (ws: WebSocket) => ws.readyState === WebSocket.OPEN
const tell = (ws: WebSocket, message: FromServer) => { if (isOpen(ws)) ws.send(JSON.stringify(message)) }
const refuse = (ws: WebSocket, why: Refusal, id = '') => tell(ws, { Refused: { why, id } })
const peerOf = (ws: WebSocket) => ws.deserializeAttachment() as Peer

/** The ID of the member with this secret. Everybody may know it, and only the same computer can come with it. */
async function idOf(secret: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return Array.from(new Uint8Array(hash, 0, 16), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** One board: its members, and everything that was posted. */
export class Board extends DurableObject<Env> {
  private checked = false
  private readonly sql = this.ctx.storage.sql

  fetch(request: Request): Response {
    const { 0: client, 1: ws } = new WebSocketPair()
    this.ctx.acceptWebSocket(ws)
    ws.serializeAttachment({ ip: request.headers.get('CF-Connecting-IP') ?? '', member: '', sent: 0, acked: 0 } satisfies Peer)
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    // The computer repeats it on its next connection, which may be there already.
    if (!isOpen(ws)) return
    let m: ToServer | null
    try {
      m = JSON.parse(data as string)
    } catch {
      m = null
    }
    if (!m) return refuse(ws, 'BadMessage')
    if ((m.Create || m.Join || m.Hello) && peerOf(ws).member) return refuse(ws, 'BadMessage')
    if (m.Create) return this.create(ws, m.Create)
    const board = this.board()
    if (!board) return refuse(ws, 'UnknownBoard')
    if (m.Join) return this.join(ws, m.Join)
    if (m.Hello) return this.hello(ws, m.Hello)
    const peer = peerOf(ws)
    const member = this.member(peer.member)
    if (!member) return refuse(ws, 'NotMember')
    if (m.Post) return this.post(ws, peer, member, m.Post)
    if (m.Ack) return this.ack(ws, peer, m.Ack)
    const admin = peer.member === board.creator
    if (m.MemberInvites) {
      const { id, enabled } = m.MemberInvites
      if (!admin || !isId(id) || typeof enabled !== 'boolean') return refuse(ws, 'BadMessage')
      this.sql.exec('UPDATE board SET member_can_invite = ?', Number(enabled))
      this.broadcast({ MemberInvites: { id, enabled } })
      return
    }
    const issue = m.GroupInvite ?? m.Invite
    if (issue) {
      const { id, box } = issue
      if (!isId(id)) return refuse(ws, 'BadMessage')
      const uses = m.GroupInvite ? m.GroupInvite.uses : '1'
      if ((!admin && board.member_can_invite !== 1) || !isBox(box, LIMITS.welcome) || typeof uses !== 'string')
        return refuse(ws, 'BadMessage', id)
      const remaining = uses === 'unlimited' ? -1 : Number(uses)
      if (uses !== 'unlimited' && (!isCount(remaining) || remaining === 0 || String(remaining) !== uses))
        return refuse(ws, 'BadMessage', id)
      return this.invite(ws, peer.member, id, box, remaining)
    }
    const manage = m.RevokeInvite ?? m.Invites
    if (manage) {
      const { id } = manage
      if (!isId(id)) return refuse(ws, 'BadMessage')
      if (!admin) return refuse(ws, 'BadMessage', id)
      if (m.RevokeInvite) {
        const { invite } = m.RevokeInvite
        if (!isId(invite)) return refuse(ws, 'BadMessage', id)
        this.sql.exec('DELETE FROM invites WHERE id = ?', invite)
        return tell(ws, { Revoked: { id } })
      }
      const active = this.sql.exec<{ id: string; remaining: number; until: number }>(
        'SELECT id, remaining, until FROM invites WHERE remaining <> 0 AND until > ? ORDER BY rowid DESC', Date.now()).toArray()
      return tell(ws, { Invitations: { id, active } })
    }
    if (m.Remove && (admin || m.Remove.member === peer.member)) return this.remove(m.Remove)
    refuse(ws, 'BadMessage')
  }

  webSocketClose(ws: WebSocket) {
    const { member } = peerOf(ws)
    if (!member || !this.board() || !this.member(member)) return
    this.seen(member)
    this.presence(ws)
  }

  webSocketError(ws: WebSocket) {
    this.webSocketClose(ws)
  }

  private seen(member: string, after = -1) {
    this.sql.exec('UPDATE members SET seen = ?, acked = max(acked, ?) WHERE id = ?', Date.now(), after, member)
  }

  /** Forget invitations that have ended, and a board that nobody uses. */
  async alarm() {
    if (!this.board()) return
    const now = Date.now()
    for (const ws of this.ctx.getWebSockets()) if (isOpen(ws)) this.seen(peerOf(ws).member)
    const { newest } = this.sql.exec<{ newest: number }>('SELECT max(seen) AS newest FROM members').one()
    if (newest <= now - LIMITS.unused) return this.end()
    this.sql.exec('DELETE FROM invites WHERE until <= ?', now)
    await this.schedule()
  }

  // Members. These check first what takes time. After that nothing waits, so nobody else can come in between.

  private async create(ws: WebSocket, { secret, token, presence, member_can_invite = false }: NonNullable<ToServer['Create']>) {
    if (!isText(secret, 100) || typeof member_can_invite !== 'boolean') return refuse(ws, 'BadMessage')
    if (!this.board()) {
      if (this.env.CREATE_TOKEN && token !== this.env.CREATE_TOKEN) return refuse(ws, 'NotMember')
      if (this.env.CREATIONS && !(await this.env.CREATIONS.limit({ key: peerOf(ws).ip })).success) return refuse(ws, 'TooMany')
    }
    const member = await idOf(secret)
    // The same request may come again.
    if (!this.board()) {
      this.sql.exec(`
        CREATE TABLE board(creator TEXT NOT NULL, member_can_invite INTEGER NOT NULL DEFAULT 0, last INTEGER NOT NULL, characters INTEGER NOT NULL);
        CREATE TABLE members(id TEXT PRIMARY KEY, seen INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0, last_id TEXT NOT NULL DEFAULT '', last_n INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE posts(n INTEGER PRIMARY KEY, id TEXT NOT NULL, author TEXT NOT NULL, box TEXT NOT NULL);
        ${invitations}
      `)
      this.sql.exec('INSERT INTO board(creator, member_can_invite, last, characters) VALUES(?, ?, 0, 0)', member, Number(member_can_invite))
      this.add(member)
    }
    this.welcome(ws, member, 0, presence)
    await this.schedule()
  }

  private async join(ws: WebSocket, { invite, secret, presence }: NonNullable<ToServer['Join']>) {
    if (!isId(invite) || !isText(secret, 100)) return refuse(ws, 'BadMessage')
    const member = await idOf(secret)
    // No await between checking the limit, recording the claim and adding the member.
    if (!isOpen(ws) || peerOf(ws).member || !this.board()) return
    const isNew = !this.member(member)
    const open = this.sql.exec<{ box: string; remaining: number; claimed: number }>(`
      SELECT box, remaining, EXISTS(SELECT 1 FROM claims WHERE invite = id AND member = ?) AS claimed
      FROM invites WHERE id = ? AND until > ?`, member, invite, Date.now()).toArray()[0]
    if (!open || (open.claimed ? isNew : open.remaining === 0)) return refuse(ws, 'UnknownInvite', invite)
    if (isNew && this.members().length >= LIMITS.members) return refuse(ws, 'TooMany')
    if (!open.claimed) {
      this.forgetReceipt(member)
      this.sql.exec('INSERT INTO claims(invite, member) VALUES(?, ?)', invite, member)
      this.sql.exec('UPDATE invites SET remaining = remaining - 1 WHERE id = ? AND remaining > 0', invite)
    }
    if (isNew) {
      this.add(member)
      this.broadcast({ Members: { members: this.members() } })
    }
    tell(ws, { Joined: { box: open.box } })
    this.welcome(ws, member, 0, presence)
  }

  private async hello(ws: WebSocket, { secret, after, presence }: NonNullable<ToServer['Hello']>) {
    if (!isText(secret, 100) || !isCount(after)) return refuse(ws, 'BadMessage')
    this.welcome(ws, await idOf(secret), after, presence)
  }

  private add(member: string) {
    this.sql.exec('INSERT INTO members(id, seen, acked) VALUES(?, ?, 0)', member, Date.now())
  }

  /** The connection belongs to this member from now on, if there is one. */
  private welcome(ws: WebSocket, member: string, after: number, presence?: boolean) {
    const board = this.board()
    if (!board || !this.member(member)) return refuse(ws, 'NotMember')
    if (!isOpen(ws) || peerOf(ws).member) return
    // The computer has come back before its last connection was found dead.
    for (const other of this.socketsOf(member)) if (other !== ws) other.close(4000, 'replaced')
    // Hello confirms a saved position even if the last Ack was lost.
    this.seen(member, after <= board.last ? after : -1)
    const sent = Math.min(after, board.last)
    ws.serializeAttachment({ ...peerOf(ws), member, presence: presence === true, sent, acked: sent } satisfies Peer)
    tell(ws, { Welcome: { first: this.first(), members: this.members(), group_invites: true, admin: board.creator === member, member_can_invite: board.member_can_invite === 1 } })
    this.presence()
    this.feed(ws)
  }

  // Active claims still bar a departing member from reusing the same code.
  private forgetReceipt(member: string) {
    this.sql.exec('DELETE FROM claims WHERE member = ? AND invite IN (SELECT id FROM invites WHERE remaining = 0)', member)
    this.sql.exec('DELETE FROM invites WHERE remaining = 0 AND id NOT IN (SELECT invite FROM claims)')
  }

  private async invite(ws: WebSocket, issuer: string, id: string, box: string, remaining: number) {
    if (this.sql.exec('SELECT 1 FROM invites WHERE id = ?', id).toArray().length) return refuse(ws, 'BadMessage', id)
    this.sql.exec('INSERT INTO invites(id, issuer, until, box, remaining) VALUES(?, ?, ?, ?, ?)', id, issuer, Date.now() + LIMITS.invited, box, remaining)
    this.sql.exec('DELETE FROM invites WHERE remaining <> 0 AND rowid NOT IN (SELECT rowid FROM invites WHERE remaining <> 0 ORDER BY rowid DESC LIMIT ?)', LIMITS.invites)
    tell(ws, { Invited: { id } })
    await this.schedule()
  }

  private remove({ member }: NonNullable<ToServer['Remove']>) {
    if (!isId(member) || !this.member(member)) return
    this.sql.exec('DELETE FROM members WHERE id = ?', member)
    // The invitation that brought them does not bring them back, and neither does one that they have made.
    this.forgetReceipt(member)
    this.sql.exec('DELETE FROM invites WHERE issuer = ?', member)
    for (const ws of this.socketsOf(member)) ws.close(4003, 'not a member any more')
    if (!this.members().length) return this.end()
    this.broadcast({ Members: { members: this.members() } })
    this.presence()
  }

  private broadcast(message: FromServer) {
    for (const ws of this.ctx.getWebSockets()) if (peerOf(ws).member) tell(ws, message)
  }

  private async end() {
    for (const ws of this.ctx.getWebSockets()) ws.close(4004, 'the board has ended')
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  private first() {
    return this.sql.exec<{ first: number }>('SELECT coalesce(min(n), (SELECT last + 1 FROM board)) AS first FROM posts').one().first
  }

  /** A replaced socket may still be listed. Never send a snapshot before authentication. */
  private presence(closed?: WebSocket) {
    const connections = this.ctx.getWebSockets().filter(ws => ws !== closed && isOpen(ws)).map(ws => ({ ws, peer: peerOf(ws) }))
    if (!connections.some(({ peer }) => peer.presence)) return
    const peers = this.sql.exec<{ id: string; acked: number }>('SELECT id, acked FROM members ORDER BY rowid').toArray()
      .map(row => ({ ...row, online: connections.some(({ peer }) => peer.member === row.id) }))
    const first = this.first()
    const { last } = this.sql.exec<{ last: number }>('SELECT last FROM board').one()
    const message = JSON.stringify({ Presence: { first, last, peers } } satisfies FromServer)
    for (const { ws, peer } of connections) {
      if (peer.presence && peers.some(p => p.id === peer.member)) ws.send(message)
    }
  }

  // Posts.

  private post(ws: WebSocket, peer: Peer, member: Member, { id, box }: NonNullable<ToServer['Post']>) {
    if (!isId(id) || !isBox(box, LIMITS.box)) return refuse(ws, 'BadMessage', isId(id) ? id : '')
    // A computer sends one post after the other, so only its last one can come again.
    if (member.last_id === id) return tell(ws, { Accepted: { id, n: member.last_n } })
    const { last, characters } = this.sql.exec<Stored>('SELECT * FROM board').one()
    const n = last + 1
    this.sql.exec('INSERT INTO posts VALUES(?, ?, ?, ?)', n, id, peer.member, box)
    this.sql.exec('UPDATE members SET last_id = ?, last_n = ? WHERE id = ?', id, n, peer.member)
    this.sql.exec('UPDATE board SET last = ?, characters = ?', n, this.prune(characters + box.length + LIMITS.row))
    tell(ws, { Accepted: { id, n } })
    // Its author needs it back only after something that is still on its way there.
    if (peer.acked === n - 1) ws.serializeAttachment({ ...peer, sent: n, acked: n } satisfies Peer)
    for (const other of this.ctx.getWebSockets()) this.feed(other)
  }

  /** Keep the board within its limit. The members have what goes, unless they were away for very long. */
  private prune(characters: number): number {
    while (characters > LIMITS.characters) {
      // Many at once, so that this happens rarely. The latest one always stays.
      const gone = this.sql.exec<{ size: number }>(`DELETE FROM posts
        WHERE n < coalesce((SELECT n FROM posts ORDER BY n LIMIT 1 OFFSET 1000), (SELECT max(n) FROM posts)) RETURNING length(box) AS size`).toArray()
      if (!gone.length) break
      characters = gone.reduce((left, { size }) => left - size - LIMITS.row, characters)
    }
    return characters
  }

  private ack(ws: WebSocket, peer: Peer, { n }: NonNullable<ToServer['Ack']>) {
    if (!isCount(n) || n > peer.sent) return refuse(ws, 'BadMessage')
    if (n <= peer.acked) return
    const changed = this.sql.exec('UPDATE members SET acked = ? WHERE id = ? AND acked < ? RETURNING id', n, peer.member, n)
    if (changed.toArray().length) this.presence()
    ws.serializeAttachment({ ...peer, acked: n } satisfies Peer)
    this.feed(ws)
  }

  /** Hand out the next page to a member, unless one is still on its way. */
  private feed(ws: WebSocket) {
    const peer = peerOf(ws)
    if (!peer.member || peer.sent > peer.acked) return
    const posts: Post[] = []
    let size = 0
    for (const post of this.sql.exec<Post>('SELECT n, id, author, box FROM posts WHERE n > ? ORDER BY n LIMIT ?', peer.sent, LIMITS.page)) {
      size += post.box.length
      if (posts.length && size > LIMITS.pageCharacters) break
      posts.push(post)
    }
    const last = posts.at(-1)
    if (!last) return
    ws.serializeAttachment({ ...peer, sent: last.n } satisfies Peer)
    tell(ws, { Posts: { posts } })
  }

  // What is stored.

  private board(): Stored | undefined {
    if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'board'").toArray().length) return
    // Boards made before receipts existed have no evidence for absent members.
    if (!this.checked) {
      if (!this.sql.exec("SELECT 1 FROM pragma_table_info('members') WHERE name = 'acked'").toArray().length)
        this.sql.exec('ALTER TABLE members ADD COLUMN acked INTEGER NOT NULL DEFAULT -1')
      if (!this.sql.exec("SELECT 1 FROM pragma_table_info('board') WHERE name = 'member_can_invite'").toArray().length)
        this.sql.exec('ALTER TABLE board ADD COLUMN member_can_invite INTEGER NOT NULL DEFAULT 0')
      if (this.sql.exec("SELECT 1 FROM pragma_table_info('invites') WHERE name = 'member'").toArray().length)
        this.sql.exec(`
          ALTER TABLE invites RENAME TO legacy_invites;
          ${invitations}
          INSERT INTO invites SELECT id, issuer, until, box, member = '' FROM legacy_invites ORDER BY rowid;
          INSERT INTO claims SELECT id, member FROM legacy_invites WHERE member <> '';
          DROP TABLE legacy_invites;
        `)
      if (!this.sql.exec("SELECT 1 FROM pragma_table_info('board') WHERE name = 'creator'").toArray().length)
        this.sql.exec("ALTER TABLE board ADD COLUMN creator TEXT NOT NULL DEFAULT ''")
      // A hidden SQLite rowid can be renumbered by a rebuild. Never use it as proof on its own.
      // Require both an independent creation record and the original, still-present first row.
      const name = this.ctx.id.name
      const creator = isId(name) && this.env.LEGACY_CREATORS?.[name]
      if (isId(creator))
        this.sql.exec("UPDATE board SET creator = ?1 WHERE creator = '' AND EXISTS (SELECT 1 FROM members WHERE rowid = 1 AND id = ?1)", creator)
      this.checked = true
    }
    return this.sql.exec<Stored>('SELECT * FROM board').one()
  }

  private member(id: string): Member | undefined {
    return this.sql.exec<Member>('SELECT last_id, last_n FROM members WHERE id = ?', id).toArray()[0]
  }

  private members(): string[] {
    return this.sql.exec<{ id: string }>('SELECT id FROM members ORDER BY rowid').toArray().map(({ id }) => id)
  }

  private socketsOf(member: string) {
    return this.ctx.getWebSockets().filter((ws) => peerOf(ws).member === member)
  }

  /** Wake up when the next thing runs out. */
  private async schedule() {
    if (!this.board()) return
    const { next } = this.sql.exec<{ next: number }>(
      'SELECT min(t) AS next FROM (SELECT min(until) AS t FROM invites UNION ALL SELECT max(seen) + ? FROM members)', LIMITS.unused).one()
    const set = await this.ctx.storage.getAlarm()
    if (set === null || next < set) await this.ctx.storage.setAlarm(next)
  }
}

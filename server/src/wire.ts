/**
 * What a member's computer and the server tell each other: JSON objects with one field, which names
 * the message. The server never sees names, texts or the key that opens them.
 */

export type Post = { n: number; id: string; author: string; box: string }

export type ToServer = {
  /** A connection begins with one of these three. The member's ID follows from the secret. */
  Create?: { member_can_invite?: boolean; presence?: boolean; secret: string; token: string }
  Join?: { invite: string; presence?: boolean; secret: string }
  /** `after` is the last post that this computer has. */
  Hello?: { presence?: boolean; secret: string; after: number }
  Post?: { id: string; box: string }
  /** Everything up to this number has arrived, so more can come. */
  Ack?: { n: number }
  MemberInvites?: { id: string; enabled: boolean }
  Invite?: { id: string; box: string }
  GroupInvite?: { id: string; box: string; uses: string }
  Invites?: { id: string }
  RevokeInvite?: { id: string; invite: string }
  /** Take somebody off the board, or leave it. */
  Remove?: { member: string }
}

export type Refusal = 'BadMessage' | 'NotMember' | 'TooMany' | 'UnknownBoard' | 'UnknownInvite'

export type FromServer =
  /** What the invitation has for the new member. */
  | { Joined: { box: string } }
  /** The oldest post that is still here, or else the next one, and who is on the board. */
  | { Welcome: { first: number; members: string[]; admin?: boolean; group_invites?: boolean; member_can_invite?: boolean } }
  | { Posts: { posts: Post[] } }
  | { Accepted: { id: string; n: number } }
  | { Members: { members: string[] } }
  /** Only on connections that asked for it. -1 means the server has no receipt history. */
  | { Presence: { first: number; last: number; peers: { id: string; online: boolean; acked: number }[] } }
  | { MemberInvites: { id: string; enabled: boolean } }
  | { Invited: { id: string } }
  | { Invitations: { id: string; active: { id: string; remaining: number; until: number }[] } }
  | { Revoked: { id: string } }
  | { Refused: { why: Refusal; id: string } }

const HEX = /^[0-9a-f]{32}$/

export const isId = (x: unknown): x is string => typeof x === 'string' && HEX.test(x)
export const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0
export const isText = (x: unknown, longest: number): x is string => typeof x === 'string' && x.length <= longest
/** Something encrypted, in the letters of base64url. */
export const isBox = (x: unknown, longest: number): x is string => isText(x, longest) && /^[\w-]*$/.test(x)

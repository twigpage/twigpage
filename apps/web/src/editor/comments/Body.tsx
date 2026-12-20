import { type BodyBlock, type InlineToken, parseBody } from './body.ts'

/** A comment body rendered from our Markdown subset. Everything is React text: no HTML from the body reaches the page. */
export function CommentBody({ body }: { body: string }) {
  const blocks = parseBody(body)
  return (
    <div className="tp-comment-body">
      {blocks.map((block, index) => (
        // Blocks have no identity of their own; the body is re-rendered as a whole.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <Block key={index} block={block} />
      ))}
    </div>
  )
}

function Block({ block }: { block: BodyBlock }) {
  if (block.kind === 'paragraph')
    return (
      <p>
        <Inline tokens={block.children} />
      </p>
    )
  const items = block.items.map((item, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: list items have no identity
    <li key={index}>
      <Inline tokens={item} />
    </li>
  ))
  return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>
}

function Inline({ tokens }: { tokens: InlineToken[] }) {
  return (
    <>
      {tokens.map((token, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: tokens have no identity
        <Token key={index} token={token} />
      ))}
    </>
  )
}

function Token({ token }: { token: InlineToken }) {
  switch (token.kind) {
    case 'text':
      return token.text
    case 'mention':
      return (
        <span className="tp-comment-mention" data-user-id={token.id}>
          @{token.name}
        </span>
      )
    case 'code':
      return <code>{token.text}</code>
    case 'bold':
      return (
        <strong>
          <Inline tokens={token.children} />
        </strong>
      )
    case 'italic':
      return (
        <em>
          <Inline tokens={token.children} />
        </em>
      )
    case 'link':
      return (
        <a href={token.href} target="_blank" rel="noopener noreferrer nofollow">
          <Inline tokens={token.children} />
        </a>
      )
  }
}

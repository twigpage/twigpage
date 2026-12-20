import type { BlockContent, Data, DefinitionContent, Literal, Node, Parent, PhrasingContent } from 'mdast'

/** Syntax-tree nodes for our extensions, in the shape the remark ecosystem uses for them. */
export interface Math extends Literal {
  type: 'math'
}
export interface InlineMath extends Literal {
  type: 'inlineMath'
  data?: Data & { /** The formula as it was written, with its dollars or brackets. */ source?: string }
}
interface DirectiveFields {
  name: string
  attributes?: Record<string, string | null | undefined> | null | undefined
}
export interface ContainerDirective extends Parent, DirectiveFields {
  type: 'containerDirective'
  children: (BlockContent | DefinitionContent)[]
}
export interface LeafDirective extends Node, DirectiveFields {
  type: 'leafDirective'
  children: PhrasingContent[]
}
export interface TextDirective extends Node, DirectiveFields {
  type: 'textDirective'
  children: PhrasingContent[]
}

declare module 'mdast' {
  interface RootContentMap {
    math: Math
    containerDirective: ContainerDirective
    leafDirective: LeafDirective
  }
  interface BlockContentMap {
    math: Math
    containerDirective: ContainerDirective
    leafDirective: LeafDirective
  }
  interface PhrasingContentMap {
    inlineMath: InlineMath
    textDirective: TextDirective
  }
  interface ParagraphData extends Data {
    /** Set on the paragraph that holds a container directive's label. */
    directiveLabel?: boolean | undefined
  }
}

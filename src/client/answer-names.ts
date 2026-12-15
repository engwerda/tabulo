import type { Schema, SchemaAST } from "effect"
import {
  AddCommentResult,
  Board,
  CardDetail,
  CardPullRequests,
  CardUpdateResult,
  CloseSprintResult,
  CreateCardResult,
  Dashboard,
  Epics,
  Insights,
  MoveCardResult,
  OrgRepos,
  Plan,
  PlanResult,
  SearchResults,
  type Section,
  SprintDeleted,
} from "../shared/api.ts"

/** A repository an answer names: by its `owner/name`, in any case, and its Forgejo id. */
export type NamedRepo = { readonly repo: string; readonly repoId: number }

const loaded = <A>(section: Section<A>) => (section._tag === "Loaded" ? section.items : [])

/** The repository of the issue whose key is `key`, an `owner/name#number`, and its id. */
const ofKey = ({ key, repoId }: { readonly key: string; readonly repoId: number }): NamedRepo => ({
  repo: key.slice(0, key.lastIndexOf("#")),
  repoId,
})

/** Each repository a board or plan read listed the issues of, in the organization it read. */
const readRepos = ({ org, readRepos }: Board | Plan): ReadonlyArray<NamedRepo> =>
  readRepos.map(({ repo, repoId }) => ({ repo: `${org}/${repo}`, repoId }))

/** What a schema's answer names: each repository, as `names` finds them in the answer. */
const naming = <A>(
  schema: Schema.Decoder<A>,
  names: (answer: A) => Iterable<NamedRepo>,
): readonly [object, (answer: unknown) => Iterable<NamedRepo>] => [
  schema,
  names as (answer: unknown) => Iterable<NamedRepo>,
]

/**
 * Each answer of the server that names repositories by the name Forgejo gave them and their Forgejo
 * id, by its schema, and the repositories it names: the one list of them, which `heardRead` and
 * `heardWrite` hear every answer by. Every schema of the API that names a repository by its id is
 * one of these, a part of one, a request's, or one of `REQUEST_NAMES`
 * (`test/answer-names.test.ts`). The CI summary of insights names its slowest workflows'
 * repositories by their name alone, which the same answer's `repoStats` names in full.
 */
export const NAMING_ANSWERS: ReadonlyMap<object, (answer: unknown) => Iterable<NamedRepo>> =
  new Map([
    naming(Board, readRepos),
    naming(Plan, readRepos),
    naming(OrgRepos, (listing) =>
      listing.map(({ fullName, repoId }) => ({ repo: fullName, repoId })),
    ),
    naming(Dashboard, (dashboard) => [
      ...loaded(dashboard.reviewRequests),
      ...loaded(dashboard.assigned),
      ...loaded(dashboard.mentioned),
      ...loaded(dashboard.created),
      ...loaded(dashboard.notifications),
    ]),
    naming(SearchResults, ({ items }) => items),
    naming(Insights, ({ repoStats, attention, milestones }) =>
      [...repoStats, ...attention, ...milestones].map(({ fullName, repoId }) => ({
        repo: fullName,
        repoId,
      })),
    ),
    naming(Epics, ({ epics }) =>
      epics.flatMap((epic) =>
        [...epic.issues, ...(epic.issue === null ? [] : [epic.issue])].flatMap((issue) =>
          issue._tag === "Issue" ? [issue] : [],
        ),
      ),
    ),
    naming(CardPullRequests, ({ pullRequests }) => pullRequests),
    naming(MoveCardResult, ({ card }) => [ofKey(card)]),
    naming(CreateCardResult, ({ card }) => [ofKey(card)]),
    naming(CardUpdateResult, ({ card }) => [ofKey(card)]),
    naming(PlanResult, (result) => [ofKey(result)]),
    naming(SprintDeleted, ({ returned }) => returned.map(ofKey)),
    naming(CloseSprintResult, ({ moved }) => moved.map(ofKey)),
  ])

/**
 * The answers that name a repository by the name the request read it by, which they echo, never
 * the one Forgejo gave it: an issue's comments (`CardComment.repo`), which Forgejo rendered under
 * that name. Forgejo answers a repository's old name too, by redirect, so they say nothing of which
 * name it has, and claim none.
 */
export const REQUEST_NAMES: ReadonlySet<object> = new Set([CardDetail, AddCommentResult])

/** The nodes `ast` holds as parts: an object's fields, an array's elements, a union's members. */
const partsOf = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> => {
  switch (ast._tag) {
    case "Objects":
      return [
        ...ast.propertySignatures.map(({ type }) => type),
        ...ast.indexSignatures.map(({ type }) => type),
      ]
    case "Arrays":
      return [...ast.elements, ...ast.rest]
    case "Union":
      return ast.types
    case "Suspend":
      return [ast.thunk()]
    case "Declaration":
      return ast.typeParameters
    default:
      return []
  }
}

/** Every node `ast` reaches, `ast` among them. */
export const reachedFrom = (ast: SchemaAST.AST): ReadonlySet<SchemaAST.AST> => {
  const seen = new Set<SchemaAST.AST>()
  const next = [ast]
  for (let node = next.pop(); node !== undefined; node = next.pop()) {
    if (seen.has(node)) continue
    seen.add(node)
    next.push(...partsOf(node))
  }
  return seen
}

/** Whether an answer of `schema` names a repository by its Forgejo id: it has a `repoId` field. */
export const namesRepositories = (schema: Schema.Top) =>
  [...reachedFrom(schema.ast)].some(
    (node) =>
      node._tag === "Objects" && node.propertySignatures.some(({ name }) => name === "repoId"),
  )

/**
 * Each repository `answer`, an answer of the schema `schema`, names, by its `owner/name` and id
 * (`NAMING_ANSWERS`); none for an answer that names no repository, or names it only by the
 * request's name (`REQUEST_NAMES`). Any other schema that names repositories and is not among
 * `NAMING_ANSWERS` throws, so none goes unheard.
 */
export const namedIn = <A>(schema: Schema.Decoder<A>, answer: A): ReadonlyArray<NamedRepo> => {
  const names = NAMING_ANSWERS.get(schema)
  if (names === undefined && namesRepositories(schema) && !REQUEST_NAMES.has(schema)) {
    throw new Error("An answer that names repositories has no entry in NAMING_ANSWERS")
  }
  return [...(names?.(answer) ?? [])].map(({ repo, repoId }) => ({ repo, repoId }))
}

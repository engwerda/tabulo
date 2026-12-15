import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { useSearchParams } from "wouter"
import {
  DEFAULT_INSIGHT_DAYS,
  INSIGHT_DAYS,
  INSIGHT_GRAIN,
  type InsightDays,
  type Insights,
} from "../../shared/api.ts"
import { browserTimeZone, fetchInsights, fetchOrgs } from "../api.ts"
import { useLastBoard } from "../board/use-last-board.ts"
import { formatSpan } from "../charts/scale.ts"
import { boardCardHref } from "../epics/epics-view.ts"
import { relativeTime } from "../format.ts"
import { forgejoUrl } from "../issue/preview.ts"
import { ChooseRepos } from "../scope/ChooseRepos.tsx"
import { ORGS } from "../scope/OrgPicker.tsx"
import { ScopeBar } from "../scope/ScopeBar.tsx"
import { useRepoSelection } from "../scope/use-repo-selection.ts"
import { useViewer } from "../session.ts"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { PageTitle } from "../ui/PageTitle.tsx"
import { buttonClass, cardClass, pageContainer, Segmented } from "../ui/primitives.tsx"
import { InsightsDashboard } from "./InsightsDashboard.tsx"
import { PersonPicker } from "./PersonPicker.tsx"
import { personChoices } from "./people.ts"
import { GRAIN_WORDS, windowNote } from "./periods.ts"
import { incompleteNotice, insightsSummary, RANGE_LABELS } from "./summary.ts"

const STALE_TIME_MS = 5 * 60 * 1000

/** One parameter of the address, which a change replaces in history; null removes it. */
const useParam = (name: string) => {
  const [params, setParams] = useSearchParams()
  const set = (value: string | null) =>
    setParams(
      (current) => {
        const updated = new URLSearchParams(current)
        if (value === null) updated.delete(name)
        else updated.set(name, value)
        return updated
      },
      { replace: true },
    )
  return [params.get(name), set] as const
}

const useRange = () => {
  const [param, setParam] = useParam("days")
  const days = INSIGHT_DAYS.find((allowed) => String(allowed) === param) ?? DEFAULT_INSIGHT_DAYS
  const setDays = (next: InsightDays) =>
    setParam(next === DEFAULT_INSIGHT_DAYS ? null : String(next))
  return [days, setDays] as const
}

/** The login in `?user=` that the numbers are narrowed to; null for everyone. */
const usePerson = () => {
  const [param, setParam] = useParam("user")
  return [param === "" ? null : param, setParam] as const
}

const CopyIcon = ({ copied }: { readonly copied: boolean }) => (
  <svg viewBox="0 0 16 16" className="size-3.5" fill="none" aria-hidden="true">
    {copied ? (
      <path
        d="M3.5 8.5l3 3 6-7"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    ) : (
      <path
        d="M5.5 5.5V3.75c0-.69.56-1.25 1.25-1.25h5.5c.69 0 1.25.56 1.25 1.25v5.5c0 .69-.56 1.25-1.25 1.25H10.5M3.75 5.5h5.5c.69 0 1.25.56 1.25 1.25v5.5c0 .69-.56 1.25-1.25 1.25h-5.5c-.69 0-1.25-.56-1.25-1.25v-5.5c0-.69.56-1.25 1.25-1.25z"
        stroke="currentColor"
        strokeWidth={1.3}
      />
    )}
  </svg>
)

const CopySummary = ({
  insights,
  orgName,
}: {
  readonly insights: Insights | undefined
  readonly orgName: string
}) => {
  const queryClient = useQueryClient()
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle")
  const copy = async () => {
    if (insights === undefined) return
    try {
      await navigator.clipboard.writeText(
        insightsSummary(insights, orgName, (page) => forgejoUrl(queryClient, page)),
      )
      setState("copied")
    } catch {
      setState("failed")
    }
    window.setTimeout(() => setState("idle"), 2000)
  }
  return (
    <button
      type="button"
      onClick={() => void copy()}
      disabled={insights === undefined}
      title="Copy the headline numbers as Markdown"
      className={`${buttonClass.secondary} shrink-0`}
    >
      <CopyIcon copied={state === "copied"} />
      <span aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy summary"}
      </span>
    </button>
  )
}

const bar = "animate-shimmer rounded bg-zinc-200/70 dark:bg-zinc-800"

/** A card placeholder: its title and description lines over an empty plot. */
const CardPlaceholder = ({ className }: { readonly className: string }) => (
  <div className={`${cardClass} flex flex-col gap-2 p-4 sm:p-5 ${className}`}>
    <div className={`h-3.5 w-28 ${bar}`} />
    <div className={`h-3 w-44 ${bar}`} />
    <div className="mt-4 flex-1 animate-shimmer rounded-lg bg-zinc-100 dark:bg-zinc-800/50" />
  </div>
)

/** Placeholders in the shape of the dashboard: the headline numbers, then two rows of cards. */
const Skeleton = () => (
  <div role="status" className="flex flex-col gap-4">
    <span className="sr-only">Loading insights…</span>
    <div className={`${cardClass} overflow-hidden`}>
      <div className="grid grid-cols-2 gap-px bg-zinc-200/80 lg:grid-cols-4 dark:bg-zinc-800">
        {["open", "pulls", "closed", "merged"].map((key) => (
          <div
            key={key}
            className="flex flex-col gap-2.5 bg-white px-4 py-3.5 sm:px-5 sm:py-4 dark:bg-zinc-900"
          >
            <div className={`h-3 w-24 ${bar}`} />
            <div className={`h-6 w-12 ${bar}`} />
            <div className={`h-3 w-32 ${bar}`} />
          </div>
        ))}
      </div>
      <div className="h-[3.75rem] border-t border-zinc-200/80 dark:border-zinc-800" />
    </div>
    <div className="grid gap-4 lg:grid-cols-3">
      <CardPlaceholder className="h-[26rem] lg:col-span-2" />
      <CardPlaceholder className="h-[26rem] max-lg:hidden" />
    </div>
    <div className="grid gap-4 max-md:hidden md:grid-cols-2 lg:grid-cols-3">
      <CardPlaceholder className="h-96" />
      <CardPlaceholder className="h-96" />
      <CardPlaceholder className="h-96 max-lg:hidden" />
    </div>
  </div>
)

/** The repositories that failed to load, each with Forgejo's reason. */
const failures = (failed: Insights["failedRepos"]) =>
  failed.map(({ repo, message }) => `${repo} (${message})`).join(", ")

export const InsightsPage = ({ org }: { org: string }) => {
  const repoSelection = useRepoSelection(org)
  const lastBoard = useLastBoard(org)
  const orgs = useQuery({ queryKey: ORGS, queryFn: fetchOrgs })
  const orgName =
    orgs.data?.find((candidate) => candidate.name.toLowerCase() === org.toLowerCase())?.fullName ||
    org
  const [days, setDays] = useRange()
  const [person, setPerson] = usePerson()
  const viewer = useViewer()
  const [tz] = useState(browserTimeZone)
  const chosen = repoSelection.selected.length > 0
  const insights = useQuery({
    queryKey: ["insights", org, repoSelection.selection, days, tz, person],
    queryFn: ({ client }) => fetchInsights(client, org, repoSelection.selected, days, tz, person),
    enabled: chosen,
    staleTime: STALE_TIME_MS,
    placeholderData: keepPreviousData,
  })
  const data = chosen ? insights.data : undefined

  return (
    <main>
      <div className={`${pageContainer} pb-8`}>
        <ScopeBar org={org} view="insights" repoSelection={repoSelection} />
        <PageTitle
          title="Insights"
          meta={
            data === undefined ? (
              `The last ${RANGE_LABELS[days].long}${person === null ? "" : `, involving @${person}`}`
            ) : (
              <>
                <span className="tabular-nums" title={windowNote(data.days)}>
                  {formatSpan(data.window.start, data.window.end)}
                </span>
                {" · "}
                {data.repoStats.length}{" "}
                {data.repoStats.length === 1 ? "repository" : "repositories"}
                {data.user !== null && (
                  <span title={`Issues and pull requests @${data.user} opened or is assigned to`}>
                    {" · "}involving @{data.user}
                  </span>
                )}
                {" · "}
                <span title={`Weeks and hours are in ${data.tz}`}>{data.tz}</span>
                <span className="max-sm:hidden">
                  {" · "}updated {relativeTime(data.generatedAt)}
                </span>
              </>
            )
          }
          actions={
            <>
              <Segmented
                label="Period"
                value={String(days)}
                onChange={(next) =>
                  setDays(
                    INSIGHT_DAYS.find((option) => String(option) === next) ?? DEFAULT_INSIGHT_DAYS,
                  )
                }
                options={INSIGHT_DAYS.map((option) => ({
                  value: String(option),
                  label: RANGE_LABELS[option].short,
                  title: `Last ${RANGE_LABELS[option].long}, in whole ${GRAIN_WORDS[INSIGHT_GRAIN[option]].many}`,
                }))}
              />
              <PersonPicker
                choices={
                  data === undefined
                    ? undefined
                    : personChoices(data.people, [
                        { login: viewer.login, avatarUrl: viewer.avatarUrl },
                        ...(person === null ? [] : [{ login: person, avatarUrl: "" }]),
                      ])
                }
                selected={person}
                onChange={setPerson}
              />
              <CopySummary insights={data} orgName={orgName} />
            </>
          }
        />
        <p className="sr-only" aria-live="polite">
          {insights.isFetching ? "Loading insights" : ""}
        </p>
        {repoSelection.resolving ? (
          <Skeleton />
        ) : !chosen ? (
          <ChooseRepos org={org} view="insights" repoSelection={repoSelection}>
            Pick one or more repositories to see their throughput, backlog, CI health, and what
            needs attention.
          </ChooseRepos>
        ) : data === undefined ? (
          insights.isError ? (
            <ErrorNotice
              title="Could not load insights"
              onRetry={() => void insights.refetch()}
              retrying={insights.isFetching}
            >
              {insights.error.message}
            </ErrorNotice>
          ) : (
            <Skeleton />
          )
        ) : (
          <div
            className={`flex flex-col gap-4 transition-opacity ${insights.isPlaceholderData ? "opacity-60" : ""}`}
          >
            {insights.isError && (
              <ErrorNotice
                tone="warning"
                title="Could not refresh insights"
                onRetry={() => void insights.refetch()}
                retrying={insights.isFetching}
              >
                {`Showing the last loaded numbers. ${insights.error.message}`}
              </ErrorNotice>
            )}
            {data.repoStats.length === 0 ? (
              <ErrorNotice
                title="Could not load any repository"
                onRetry={() => void insights.refetch()}
                retrying={insights.isFetching}
              >
                Every chosen repository failed to load: {failures(data.failedRepos)}. Check that you
                can still open them in Forgejo.
              </ErrorNotice>
            ) : (
              <>
                {data.failedRepos.length > 0 && (
                  <ErrorNotice
                    tone="warning"
                    title={`Could not load ${data.failedRepos.length === 1 ? "1 repository" : `${data.failedRepos.length} repositories`}`}
                    onRetry={() => void insights.refetch()}
                    retrying={insights.isFetching}
                  >
                    {`Left out of these numbers: ${failures(data.failedRepos)}.`}
                  </ErrorNotice>
                )}
                {data.incomplete.length > 0 && (
                  <ErrorNotice tone="warning" title="Some numbers are incomplete">
                    {incompleteNotice(data.incomplete)}
                  </ErrorNotice>
                )}
                <InsightsDashboard
                  insights={data}
                  boardHref={(issue) => boardCardHref(org, lastBoard, { ...issue, state: "open" })}
                  onChoosePerson={setPerson}
                />
              </>
            )}
          </div>
        )}
      </div>
    </main>
  )
}

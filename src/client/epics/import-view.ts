import type { ImportEpicsPreview, ImportEpicsResult } from "../../shared/api.ts"
import { failedRequestAs } from "../api.ts"

// What the "Import from labels" dialog says: the dry run's epics, the import's result, and a
// failure, worded for people. #29 deletes it with the importer.

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** A list of phrases as a sentence's part: "a", "a and b", "a, b, and c". */
const listed = (phrases: ReadonlyArray<string>) =>
  phrases.length <= 2
    ? phrases.join(" and ")
    : `${phrases.slice(0, -1).join(", ")}, and ${phrases.at(-1)}`

/** What the import skipped, as a sentence; empty when it skipped nothing. */
export const skippedSentence = ({
  pulls,
  unavailable,
  unread,
  claimed,
  full,
}: ImportEpicsResult["skipped"]) => {
  const phrases = [
    pulls > 0 ? count(pulls, "pull request", "pull requests") : "",
    unavailable > 0
      ? `${count(unavailable, "reference", "references")} to no issue you can read`
      : "",
    unread > 0 ? `${count(unread, "issue", "issues")} Tabulo could not look up` : "",
    claimed > 0 ? `${count(claimed, "issue", "issues")} already in another epic` : "",
    full > 0 ? `${count(full, "issue", "issues")} past an epic's 200` : "",
  ].filter((phrase) => phrase !== "")
  return phrases.length === 0 ? "" : `Skipped ${listed(phrases)}.`
}

/** What the import's result says: what it added, then what it skipped. */
export const importResultText = (result: ImportEpicsResult) => {
  const skipped = skippedSentence(result.skipped)
  const added = [
    result.epics > 0 ? count(result.epics, "epic", "epics") : "",
    result.issues > 0 ? count(result.issues, "issue", "issues") : "",
  ].filter((phrase) => phrase !== "")
  if (added.length === 0) {
    return {
      title: "Nothing added",
      detail: skipped === "" ? "The import found no new epic and no child to add." : skipped,
    }
  }
  return { title: `Added ${listed(added)}.`, detail: skipped }
}

/**
 * What the import does with titles, whatever the dry run found: it reads them again, and copies
 * the title of each epic it adds; one it imported before keeps the title it has.
 */
const COPIES =
  "The import reads these repositories again when it runs and copies the title of each new epic it adds, those of private repositories included, where everyone who can see the organization can read them. An epic it imported before keeps its title."

/**
 * What the dry run says above its list of titles, and the import it offers. It offers the import
 * with no new titles too, since the import also adds children to the epics it imported before.
 * Every dry run says that the import copies the title of each new epic it adds when it runs,
 * private ones included, since a title may be labeled or renamed after the check.
 */
export const previewText = (preview: ImportEpicsPreview) => {
  const epics = preview.preview.length
  const privateTitles = preview.preview.filter((epic) => epic.private).length
  return {
    title: epics === 0 ? "No new epic titles" : `${count(epics, "epic", "epics")} to import`,
    about:
      epics === 0
        ? "Tabulo found no epic in these repositories that it has not imported. Importing again adds back children removed from imported epics, and adds children listed since."
        : "The import adds these epics, with their children.",
    privacyNote:
      privateTitles === 0
        ? COPIES
        : privateTitles === 1
          ? `The title marked private comes from a private repository. ${COPIES}`
          : `The ${privateTitles} titles marked private come from private repositories. ${COPIES}`,
    unreadNote:
      preview.unread === 0
        ? ""
        : `Tabulo has no Forgejo requests left to look up ${count(preview.unread, "child", "children")}, so the import skips ${preview.unread === 1 ? "it" : "them"} unread. Import fewer repositories at a time to read ${preview.unread === 1 ? "it" : "them"}.`,
    action: epics === 0 ? "Import" : `Import ${count(epics, "epic", "epics")}`,
  }
}

/**
 * What a failed check or import says. A check writes nothing, so it fails plainly. An import fails
 * plainly only when `failedRequestAs` takes its answer as not saved; any other answer, a 503
 * `import_incomplete` among them, may follow a saved import, since a gateway can answer anything
 * after a save. That one quotes no answer, and the dialog offers no import until the member checks
 * the repositories again (`unconfirmed`).
 */
export const importFailure = (step: "check" | "import", error: Error) => {
  if (step === "check") {
    return {
      title: "Could not check these repositories",
      detail: error.message,
      unconfirmed: false,
    }
  }
  if (failedRequestAs(error) === "notSaved") {
    return { title: "Nothing was imported", detail: error.message, unconfirmed: false }
  }
  return {
    title: "Could not confirm the import",
    detail:
      "Tabulo could not tell whether the import was saved. The Epics page reads itself again; look there, then check these repositories again before you import.",
    unconfirmed: true,
  }
}

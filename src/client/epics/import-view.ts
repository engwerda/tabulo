import type { ImportEpicsPreview, ImportEpicsResult } from "../../shared/api.ts"

// What the "Import from labels" dialog says: the dry run's epics, and the import's result, worded
// for people. #29 deletes it with the importer.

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
  if (result.epics === 0 && result.issues === 0) {
    return {
      title: "Nothing new to add",
      detail: `Every epic and issue of these repositories is in Tabulo already.${skipped === "" ? "" : ` ${skipped}`}`,
    }
  }
  return {
    title: `Added ${count(result.epics, "epic", "epics")} and ${count(result.issues, "issue", "issues")}.`,
    detail: skipped,
  }
}

/** What the dry run says above its list of titles. */
export const previewText = (preview: ImportEpicsPreview) => {
  const epics = preview.preview.length
  const privateTitles = preview.preview.filter((epic) => epic.private).length
  return {
    title: epics === 0 ? "Nothing new to import" : `${count(epics, "epic", "epics")} to import`,
    privateNote:
      privateTitles === 0
        ? ""
        : privateTitles === 1
          ? "The title marked private comes from a private repository. Once imported, it is readable to everyone who can see the organization."
          : `The ${privateTitles} titles marked private come from private repositories. Once imported, they are readable to everyone who can see the organization.`,
    unreadNote:
      preview.unread === 0
        ? ""
        : `Tabulo has no Forgejo requests left to look up ${count(preview.unread, "child", "children")}, so the import skips ${preview.unread === 1 ? "it" : "them"} unread. Import fewer repositories at a time to read ${preview.unread === 1 ? "it" : "them"}.`,
  }
}

import { describe, expect, it } from "vitest"
import { startOfDay, zonedTime } from "../src/worker/time-zone.ts"

describe("zonedTime", () => {
  it("follows a daylight saving change within the day", () => {
    // Europe/Amsterdam leaves summer time at 01:00 UTC on Sunday 25 October 2026.
    const amsterdam = zonedTime("Europe/Amsterdam")
    expect(amsterdam(Date.UTC(2026, 9, 25, 0, 30))).toEqual({
      date: "2026-10-25",
      weekday: 6,
      hour: 2,
      minute: 30,
    })
    expect(amsterdam(Date.UTC(2026, 9, 25, 1, 30))).toEqual({
      date: "2026-10-25",
      weekday: 6,
      hour: 2,
      minute: 30,
    })
    expect(amsterdam(Date.UTC(2026, 9, 25, 22, 30))).toEqual({
      date: "2026-10-25",
      weekday: 6,
      hour: 23,
      minute: 30,
    })
    expect(amsterdam(Date.UTC(2026, 9, 25, 23, 30))).toEqual({
      date: "2026-10-26",
      weekday: 0,
      hour: 0,
      minute: 30,
    })
  })

  it("finds the instant a calendar day starts", () => {
    expect(startOfDay("Europe/Amsterdam")("2026-10-05")).toBe(Date.UTC(2026, 9, 4, 22))
    // Amsterdam is on winter time at midnight on 29 March 2026, before the change at 02:00.
    expect(startOfDay("Europe/Amsterdam")("2026-03-29")).toBe(Date.UTC(2026, 2, 28, 23))
    expect(startOfDay("America/New_York")("2026-11-02")).toBe(Date.UTC(2026, 10, 2, 5))
    expect(startOfDay("Asia/Kathmandu")("2026-11-08")).toBe(Date.UTC(2026, 10, 7, 18, 15))
  })

  it("starts a day whose midnight daylight saving skips when the clock jumps", () => {
    // Havana's clock jumps from 00:00 to 01:00 (UTC-04:00) on 8 March 2026.
    expect(startOfDay("America/Havana")("2026-03-08")).toBe(Date.UTC(2026, 2, 8, 5))
    // Santiago's clock jumps from 00:00 to 01:00 (UTC-03:00) on 6 September 2026.
    expect(startOfDay("America/Santiago")("2026-09-06")).toBe(Date.UTC(2026, 8, 6, 4))
    // Monrovia's clock jumped from 00:00 (UTC-00:44:30) to 00:44:30 (UTC) on 7 January 1972.
    expect(startOfDay("Africa/Monrovia")("1972-01-07")).toBe(Date.UTC(1972, 0, 7, 0, 44, 30))
  })

  it("starts a day whose midnight comes twice at the first one", () => {
    // Havana's clock goes back from 01:00 (UTC-04:00) to 00:00 (UTC-05:00) on 1 November 2026.
    expect(startOfDay("America/Havana")("2026-11-01")).toBe(Date.UTC(2026, 10, 1, 4))
    // São Paulo's clock went back from 00:00 (UTC-02:00) to 23:00 the day before on 18 February
    // 2018, so 18 February started at the midnight after the change.
    expect(startOfDay("America/Sao_Paulo")("2018-02-18")).toBe(Date.UTC(2018, 1, 18, 3))
  })

  it("handles offsets that are not whole hours", () => {
    // Kathmandu is UTC+05:45.
    expect(zonedTime("Asia/Kathmandu")(Date.UTC(2026, 10, 7, 18, 15))).toEqual({
      date: "2026-11-08",
      weekday: 6,
      hour: 0,
      minute: 0,
    })
    expect(zonedTime("Asia/Kathmandu")(Date.UTC(2026, 10, 7, 18, 0))).toMatchObject({
      hour: 23,
      minute: 45,
    })
  })
})

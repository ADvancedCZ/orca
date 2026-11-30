/** Cumulative costs recorded by visible, metered sessions on this host. */
export type DevinUsageReading = {
  sessionCount: number
  credits: number | null
  acus: number | null
  updatedAt: number
}

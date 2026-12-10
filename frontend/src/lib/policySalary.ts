/** Serialize the reviewed salary choices without defaulting either value. */
export function salaryPersistenceFields(reviewedSalary: number | null, livingFrequency: string | null) {
  return {
    salaryAmount: reviewedSalary != null && Number.isFinite(reviewedSalary) ? reviewedSalary.toFixed(2) : "",
    salaryFrequency: livingFrequency ? (livingFrequency.toLowerCase().startsWith("annual") ? "Annual" : "Monthly") : "",
  }
}

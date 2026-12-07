/** Read a form field as a string, defaulting a missing or file value to "". */
export function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

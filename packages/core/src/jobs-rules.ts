// A job's words without Zod, so the hub and the web app say them alike.

// A job's kind in words: "pipeline-step" -> "Pipeline step".
export function kindLabel(name: string): string {
  const words = name.replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

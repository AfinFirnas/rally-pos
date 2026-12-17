/** How an Organizer Console tool reports back: a success toast or an error banner. */
export interface AdminFeedback {
  toast: (message: string) => void;
  error: (message: string | null) => void;
}

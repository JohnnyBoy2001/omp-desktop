/** Find temporarily reveals content without changing the reader's disclosure preferences. */
import { createContext, useContext } from "react";

export const TranscriptSearchContext = createContext(false);
export const useTranscriptSearch = (): boolean => useContext(TranscriptSearchContext);

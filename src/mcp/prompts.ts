export const KEY_TAKEAWAYS_PROMPT = (transcriptId?: string) => `${
  transcriptId
    ? `Read transcript ${transcriptId} with get_transcript (format "segments"). If the result has a next_offset, keep calling with that offset until you have the whole transcript.`
    : 'Use the transcript already in this conversation. If only part of it is loaded, fetch the rest with get_transcript and next_offset first.'
}

Then write the key takeaways:

- List only concrete claims, advice, numbers, predictions and non-obvious insights. Each item gets the [hh:mm:ss] timestamp where it was said.
- Group items under short topic headings, in the order the topics come up.
- Attribute claims to the speaker when the transcript makes it clear.
- Skip the recap, banter, small talk, intros/outros, housekeeping and calls to subscribe.
- Skip ads. If a segment sounded like a sponsor read or paid promotion (e.g. "brought to you by", promo codes, product pitches), don't list it as a takeaway; mention it in one line at the end under "Sponsor reads", with its timestamp.
- Don't pad. A short episode may only have a handful of takeaways.`;

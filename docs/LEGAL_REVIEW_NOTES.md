# Legal and policy decisions for review

The privacy policy, terms, cookie policy and support page were updated on
2026-12-16 to describe what the code actually does. Wording about providers
is based on their public documentation as of that date (sources below). These
are decisions for the owner, ideally with a lawyer. None of them is a code
change I can make on my own.

## Decisions

1. **Deepgram model improvement.** Deepgram's docs say requests are enrolled
   in its Model Improvement Program unless the request sets `mip_opt_out=true`,
   and that opting out changes pricing. Conver does not opt out today, and the
   privacy policy now says so. To opt out, add `mip_opt_out: 'true'` to the
   Deepgram listen parameters in `public/index.html` (`_startDeepgram`), after
   checking the price change on your Deepgram plan.
2. **ElevenLabs retention.** ElevenLabs' agent docs give a default retention of
   2 years for conversation transcripts and audio, set per agent, with audio
   saving on by default. Check the retention and audio-saving settings that
   apply to the Speech Engine resources in the ElevenLabs dashboard. A shorter
   period, or turning audio saving off, would let the policy promise less
   retention. Changing them is an ElevenLabs account change, so I have not
   touched it.
3. **Browser speech fallback.** When Deepgram and ElevenLabs are both
   unavailable, the app falls back to the browser's speech recognition. Chrome
   sends that audio to Google and Safari to Apple. You can keep this (it is
   disclosed now) or remove the fallback so speech input stops when the
   providers are down.
4. **Age limit (18+).** The terms and privacy policy require users to be 18 or
   over, but nothing in the app checks age. Decide whether 18+ is the intended
   audience (interview and workplace practice suggests adults), whether 13–17
   should be allowed with consent, and whether the App Store age rating
   matches.
5. **Legal bases and transfers (GDPR / UK GDPR).** If you serve users in the
   EU or UK, the policy needs a legal basis for each purpose, the controller's
   postal address, a supervisory-authority complaint right, and a statement on
   international transfers (Anthropic, Deepgram, ElevenLabs, Supabase, Resend
   and Render may process data in the US). The policy now says data may be
   processed in the US but does not cover the rest.
6. **California (CCPA/CPRA).** Decide whether thresholds apply. If they do,
   add the required "categories collected / sold or shared" disclosures (the
   answer to "sold or shared" is "no" based on the code).
7. **Contact address.** Policies use `appconver@gmail.com`. Consider an
   address on your own domain once Resend's domain verification is done.
8. **Owner name.** The policies name an individual as operator. Decide whether
   a company should be named instead.

## Sources consulted

- Anthropic API retention: https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-commercial-api-data
- Deepgram Model Improvement Program: https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program
  and https://developers.deepgram.com/trust-security/
- ElevenLabs retention: https://elevenlabs.io/docs/eleven-agents/customization/privacy/retention
  and https://elevenlabs.io/docs/eleven-agents/customization/privacy/audio-saving
- ElevenLabs Zero Retention Mode (enterprise only): https://elevenlabs.io/docs/developers/resources/zero-retention-mode
- Web Speech API processing: https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API/Using_the_Web_Speech_API

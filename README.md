# Fællesbandet — sangbog & sætlister

> SvelteKit + Firebase app til Fællesbandets syng-med koncerter.
> Henter sange fra Ultimate Guitar, formatter akkord/tekst, gemmer i en fælles sangbog, og bygger sætlister med PDF-eksport til hele bandet.

## Stack

- **SvelteKit 2 + Svelte 5 (runes)** — moderne, små bundles, hostes som static fra Firebase
- **Firebase** — Auth (Google), Firestore (sangbog + sætlister), Cloud Functions (UG-fetch), Hosting
- **Tailwind v4** — design tokens i `src/app.css`
- Delt Firebase-projekt `p5-firebase-eebc1` med flere andre apps — collections er præfikset `chord_*` for at undgå konflikter

## Kom i gang

```bash
npm install
npm run dev          # SvelteKit dev server på :5173
npm run dev:emu      # Functions emulator
npm run dev:all      # Alt på én gang
```

## Login

Kun medlemmer af Fællesbandet kan logge ind. Adgangen styres af `memberUids` på `chord_bands/faellesbandet` i Firestore; både appen (`src/lib/auth.svelte.ts`) og reglerne tjekker den. Nye medlemmer inviteres fra appen (`inviteBandMember`), som opretter kontoen, tilføjer uid'et og sender en mail. [`src/lib/data/band.ts`](./src/lib/data/band.ts) bruges kun af bootstrap-scriptet.

## Datamodel (Firestore)

```
chord_users/{uid}                       — profil (oprettes ved første login)
chord_bands/{bandId}                    — band-doc med memberUids
  songs/{songId}                        — sang i sangbogen
  setlists/{setlistId}                  — sætliste med songOrder
```

## Firestore- og Storage-regler

Reglerne for hele `p5-firebase-eebc1` ligger i `~/Documents/github/personal-assistant/infra/firebase-rules/`. Dette repo har ingen regelfiler. En ændring i `chord_*`-reglerne: `npm run rules:fetch` i personal-assistant, ret filen der, commit, `npm run rules:deploy`.

## Firebase Functions — VIGTIGT

Firebase-projektet `p5-firebase-eebc1` deles med andre apps og har functions,
som ikke tilhører dette repo. Deploy aldrig alle functions samlet, da Firebase
CLI kan forsøge at slette functions, der ikke findes lokalt.

```bash
# OK: deploy kun denne apps UG-import
firebase deploy --only functions:fetchUgTab

# IKKE OK: kan forsøge at slette andre projekters functions
firebase deploy --only functions
```

## Bootstrap af bandet

Engangs-script der opretter `chord_bands/faellesbandet`-dokumentet med UID'er slået op fra Firebase Auth:

```bash
npm run bootstrap:band
```

Forudsætter `secrets/firebase-adminsdk.json` (symlink eller kopi af mat-teacher's service account — det er samme Firebase-projekt). Idempotent. Kun til at oprette bandet første gang; nye medlemmer inviteres fra appen.

## Legacy

Den oprindelige rene-HTML-version (single-page chord formatter) ligger i [`legacy/`](./legacy/) som kørbar fallback og inspirationskilde.

## Deploy

`npm run deploy` (= `deploy:web`) bygger og deployer kun hosting. `npm run deploy:fns` deployer denne apps navngivne functions. Hosting-predeploy nægter, hvis checkout'en er dirty eller bagud for live.

## Funktioner

- Sangbog med kategorier (intro, billede, farve, rækkefølge med sæt-markører) — kategorierne er bandets sætlister
- Import fra Ultimate Guitar (`fetchUgTab`) eller indsat tekst
- WYSIWYG akkord/tekst-editor med bas-linjer, transponering, kolonnelayout og sammenklappede sektioner
- Spil-visning i fuldskærm, print og PDF (band- og publikumsudgave)
- Øveoptagelser med overdub, metronom, mikrofonvalg og stemmeapparat

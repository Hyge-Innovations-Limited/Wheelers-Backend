/**
 * Splitting a name made from an email that has no dots in it (Timi, 18 Dec 2026):
 * "olojedeoluwaleke@gmail.com" read "Olojedeoluwaleke" on the admin page; it should read
 * "Olojede Oluwaleke". There is no gap to split at, so the pieces have to be names we know.
 *
 * The rules lean hard towards leaving a name alone. A wrong split ("Temi Tope" for Temitope)
 * is worse than none:
 *   - only a word of 9 letters or more is split (a one-person name is rarely that long);
 *   - every piece is 4 letters or more, or one of a few real 3-letter names (Eze, Obi, Ojo):
 *     "Ezekennedy" → "Eze Kennedy" (Timi, 19 Dec 2026: it depends on the name);
 *   - every piece is a known name, or one piece of 5+ letters is unknown and the other is a
 *     known name of 5+ letters ("Agera Ternenge", "Arewa James");
 *   - a piece that only ever starts a name (Oluwa-, Chukwu-) never stands alone;
 *   - company endings come off the end first ("Epignosis Nig Ltd");
 *   - when in doubt (no split, or two different ones), the name is left as it was.
 *
 * Known names are the list below plus names learned from our own people (learnNames): every
 * word of 4+ letters that is in the full names of at least two different people.
 */

/** Given names and surnames, lowercase, 4 letters or more. Compound names are listed whole so they are never split. */
const NAMES = new Set(`
aaron abass abayomi abdul abdulahi abdulateef abdulazeez abdulkadir abdulkareem abdullahi abdulmalik abdulrahman
abdulrasheed abdulrazak abdulwahab abel abiodun abimbola abiola abiodun abisola abosede abraham abubakar abuchi ademola
adamu adaeze adaobi adebanjo adebayo adebola adebowale adebusola adedayo adedeji adedoyin adegoke adekunle adelabu
adeleke adeniyi adenike adeola adeoti adeoye adesanya adesina adesola adetola adetunji adewale adewole adewumi adewunmi
adeyemi adeyinka adigun adio adisa adunni afolabi agbaje agboola ahmad ahmadu ahmed aisha aishat ajala ajao ajayi
ajibade ajibola ajose akande akanbi akanni akinade akinola akinwale akinyemi akpan alabi alade alamu alex alexander
alfred alhassan aliu aliyu amaka amarachi amina aminat aminu amos anderson andrew angela anthony anuoluwa ara arinola
asake ashley augustine ayinde ayobami ayodeji ayodele ayokunle ayomide ayoola ayotunde azeez babajide babalola
babatunde balogun bamidele barnabas bashir bassey bayo bello benedict benjamin bisola blessing bolaji bolanle bolu
boluwatife bukola bukky busayo caleb chibuike chibueze chidera chidi chidinma chidozie chiamaka chika chike chikezie
chima chimamanda chinedu chinonso chinwe chinyere chioma chisom chizoba christian christopher chukwudi chukwuemeka
chukwuma clement collins comfort cyril dahiru damilare damilola daniel danjuma daramola david deborah dele demilade
dennis dorcas ebuka edet edwin effiong ekene ekpo elijah elizabeth emeka emmanuel enoch esther eunice ezekiel
ezinne fagbemi falola fashola fatai fatima fatimah fatoki femi femisola festus fisayo fola folake folarin folasade
folashade folorunsho francis franklin friday funke funmi funmilayo gabriel garba gbenga george gideon godfrey
godwin grace habeeb habib hadiza halima hamza hannah harrison harry hary hassan hauwa helen henry hope ibitoye
ibrahim ibukun idowu idris ifeanyi ifeoluwa ifeoma ijeoma ikechukwu ikenna iliya iliyas iliyasu imran inioluwa
isaac isah isiaka israel iyabo jacob jamiu james jamilu janet jeremiah jesse jibril jide jimoh johnson john jonathan
joseph joshua joy julius justina kabiru kayode kazeem kehinde kelechi kemi kenneth kingsley kolade kolawole kunle
ladipo lamidi lanre lateef lawal lawrence linda lukman lydia madu mariam mark martins mary matthew mavis mayowa
michael michelle mohammed monday moses muhammad mujeeb murtala musa mustapha nasiru ndubuisi ndubusi ngozi nkechi
nkem nnamdi nneka nnena nwachukwu nwafor nwankwo nwosu obafemi obinna odunayo ogbonna ogechi ogunbiyi ogunleye
okafor okechukwu okeke okonkwo okoro okon okonjo okoye olabisi oladapo oladele oladimeji oladipo olajide olajumoke
olakunle olalekan olamide olamilekan olanrewaju olaoluwa olasunkanmi olatunde olatunji olawale olawunmi olayemi
olayinka oloje olojede olowo olowu oluchi oludare olufemi olufunmilayo olugbenga olumide olumuyiwa olusegun olusola
olutayo oluwabukola oluwadamilare oluwadamilola oluwafemi oluwafunmilayo oluwakemi oluwaleke oluwanifemi
oluwaseun oluwaseyi oluwasegun oluwatobi oluwatosin oluwatoyin olawumi omobolanle omolara omotayo omowunmi onyeka
onyekachi opeyemi oreoluwa oyebanji oyebode oyedele oyekan oyelaran oyewole patience patrick paul peace peter
philip precious promise rachael rachel rafiu raheem rasaq rasheed rebecca richard ridwan rilwan robert rotimi
ruth sadiq sadiat salami salisu samson samuel sammy sandra sarah segun seyi shehu simisola simon sodiq solomon
stanley stella stephen suleiman sulaimon sunday sylvester tajudeen taiwo temidayo temilade temitayo temitope
ternenge theophilus thomas timilehin timothy titilayo tobi tobiloba tochukwu tolu toluwalope toluwani tomiwa
tomisin tope tosin toyin tunde tunji udoh uche uchenna ugochukwu ugonna umar umaru usman uzoma victor victoria
vincent wale waleola wasiu william williams willy wuraola yakubu yemisi yetunde yinka yusuf yussuf zainab zubair
amadi anozie arinze ebere ejike fabian felix frank ifeanyichukwu jude kelvin kenechukwu kennedy kevin nnadi nnanna
obiagwu obioma obiora onyekachukwu somtochukwu uchechukwu
`.split(/\s+/).filter((word) => word.length >= 4));

/**
 * Real names of 3 letters that stand alone. Only used where every piece is a known name.
 * Not the starts of longer names (Ade-, Ola-, Olu-, Ife-): those are never a piece.
 */
const SHORT_NAMES = new Set(['ali', 'ben', 'dan', 'eze', 'ibe', 'joe', 'obi', 'ojo', 'oni', 'sam', 'tom', 'uba', 'udo']);

/** Words of 4+ letters seen in the full names of at least two different people (set by learnNames). */
let learned = new Set<string>();

/** Words that are in people's names but are not names; never learned. */
const NOT_NAMES = new Set(`
driver rider wheelers test user admin taxi ride miss master madam chief engr pastor prince princess unknown none null
uncle aunty auntie mummy mommy daddy mama papa baby barr girl lagos lekki ikeja yaba surulere ajah apapa festac ikorodu
gbagada abuja
`.split(/\s+/).filter(Boolean));

/** Only ever the start of a name (Oluwa-seun, Chukwu-emeka): never a piece on its own. */
const NEVER_ALONE_WORDS = new Set(['oluwa', 'chukwu', 'olorun', 'adewu', 'olumu']);
/** …and any name ending in -oluwa (Olaoluwa-kitan, Ifeoluwa-…): it usually starts a longer name. */
const neverAlone = (piece: string): boolean => NEVER_ALONE_WORDS.has(piece) || piece.endsWith('oluwa');

/** Company endings, taken off the end first, in the case they are written. */
const SUFFIXES: Array<[string, string]> = [
  ['limited', 'Limited'], ['ltd', 'Ltd'], ['plc', 'PLC'], ['nigeria', 'Nigeria'], ['nig', 'Nig'],
  ['enterprises', 'Enterprises'], ['enterprise', 'Enterprise'], ['ventures', 'Ventures'], ['global', 'Global'],
  ['services', 'Services'], ['logistics', 'Logistics'], ['motors', 'Motors'], ['autos', 'Autos'], ['transport', 'Transport'],
];

const MIN_SPLIT_LENGTH = 9;
const MIN_PIECE = 4;
const MIN_UNKNOWN_PAIR = 5;

/** Is this word a name we know (4+ letters: the list or learned)? */
const knownName = (piece: string): boolean => NAMES.has(piece) || learned.has(piece);

/**
 * Replace the learned names. Each word is lowercased; only letters a–z, 4 to 20 letters,
 * not a company ending, not a word that only starts names. Returns how many were kept.
 */
export function learnNames(words: Iterable<string>): number {
  const next = new Set<string>();
  const endings = new Set(SUFFIXES.map(([suffix]) => suffix));
  for (const raw of words) {
    const word = String(raw).toLowerCase();
    if (!/^[a-z]{4,20}$/.test(word) || endings.has(word) || NOT_NAMES.has(word) || neverAlone(word)) continue;
    next.add(word);
  }
  learned = next;
  return next.size;
}

/** The word list a name gives to learning: its words, lowercased, letters only. */
export function nameWords(name: string): string[] {
  return name.toLowerCase().split(/[^a-z]+/).filter(Boolean);
}

const capitalise = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();

/** The fewest known names that make up the whole word (2 or 3), or null. */
function knownPieces(word: string): string[] | null {
  let best: string[] | null = null;
  let ties = 0;
  const walk = (from: number, taken: string[]): void => {
    if (taken.length > 3) return;
    if (from === word.length) {
      if (taken.length < 2) return;
      if (!best || taken.length < best.length) { best = [...taken]; ties = 0; }
      else if (taken.length === best.length && taken.join(' ') !== best.join(' ')) ties += 1;
      return;
    }
    for (let end = from + 3; end <= word.length; end += 1) {
      const piece = word.slice(from, end);
      const known = piece.length < MIN_PIECE ? SHORT_NAMES.has(piece) : knownName(piece);
      if (known && !neverAlone(piece)) walk(end, [...taken, piece]);
    }
  };
  walk(0, []);
  return best && ties === 0 ? best : null;
}

/** A known name of 5+ letters with one unknown piece of 5+ letters before or after it; only when there is exactly one such reading. */
function oneUnknown(word: string): string[] | null {
  const found: string[][] = [];
  for (let cut = MIN_UNKNOWN_PAIR; cut <= word.length - MIN_UNKNOWN_PAIR; cut += 1) {
    const a = word.slice(0, cut);
    const b = word.slice(cut);
    if (neverAlone(a) || neverAlone(b)) continue;
    if (knownName(a) !== knownName(b)) found.push([a, b]);
  }
  return found.length === 1 ? found[0]! : null;
}

/**
 * "Olojedeoluwaleke" → "Olojede Oluwaleke", "Johnndubusi" → "John Ndubusi",
 * "Epignosisnigltd" → "Epignosis Nig Ltd". Letters only in; anything it is not sure of
 * comes back as it was, capitalised.
 */
export function splitJoinedName(word: string): string {
  const lower = word.toLowerCase();
  if (!/^[a-z]+$/.test(lower) || lower.length < MIN_SPLIT_LENGTH) return capitalise(word);

  let core = lower;
  const endings: string[] = [];
  for (let again = true; again; ) {
    again = false;
    for (const [suffix, shown] of SUFFIXES) {
      if (core.endsWith(suffix) && core.length - suffix.length >= MIN_PIECE) {
        endings.unshift(shown);
        core = core.slice(0, -suffix.length);
        again = true;
        break;
      }
    }
  }

  const pieces = knownName(core) || core.length < MIN_SPLIT_LENGTH
    ? [core]
    : knownPieces(core) ?? oneUnknown(core) ?? [core];
  return [...pieces.map(capitalise), ...endings].join(' ');
}

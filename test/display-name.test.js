// Nobody is called "Driver": an account with no name gets one from Google /
// Apple / the sign-up form, else from the email. Against the local Postgres.
//
//   node scripts/run-with-env.cjs node --test --test-force-exit test/display-name.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { nameFromEmail, joinedNameFromEmail, fillMissingName } = require('../apps/api-gateway/dist/auth/display-name.js');
const { splitJoinedName, learnNames } = require('../apps/api-gateway/dist/auth/name-words.js');
const { wordsFromNames, licenceAccountName, fixEmailNames } = require('../apps/api-gateway/dist/auth/learned-names.js');
const { isEmailMadeName } = require('../apps/api-gateway/dist/auth/display-name.js');

const prisma = new PrismaClient();
const made = [];

test('a name from the email: the first word, capitalised, no digits, split into names when run together', () => {
  assert.equal(nameFromEmail('timilehinolowu46@gmail.com'), 'Timilehin Olowu');
  assert.equal(joinedNameFromEmail('timilehinolowu46@gmail.com'), 'Timilehinolowu', 'the old name, which the fix script looks for');
  assert.equal(nameFromEmail('timilehin.olowu46@gmail.com'), 'Timilehin');
  assert.equal(nameFromEmail('ADA_OBI+wheelers@yahoo.com'), 'Ada');
  assert.equal(nameFromEmail('tunde-bakare@outlook.com'), 'Tunde');
  assert.equal(nameFromEmail('12345@gmail.com'), null, 'nothing usable');
  assert.equal(nameFromEmail(null), null);
});

// Timi, 18 Dec 2026: "Olojedeoluwaleke" on the admin page should read "Olojede Oluwaleke".
test('joined names from emails are split; one-person names are never split', () => {
  const split = {
    Olojedeoluwaleke: 'Olojede Oluwaleke',
    Johnndubusi: 'John Ndubusi',
    Ndubusijohn: 'Ndubusi John',
    Epignosisnigltd: 'Epignosis Nig Ltd',
    Iliyasabdulrasheed: 'Iliyas Abdulrasheed',
    Chisomnwosu: 'Chisom Nwosu',
    Madukenneth: 'Madu Kenneth',
    Ageraternenge: 'Agera Ternenge',
    Olowutimilehin: 'Olowu Timilehin',
    // Drivers waiting for KYC, 19 Dec 2026.
    Kingsleymamah: 'Kingsley Mamah',
    Obiagwuarinze: 'Obiagwu Arinze',
    Fabiannnanna: 'Fabian Nnanna',
    // A real 3-letter name counts when every piece is a name (Timi, 19 Dec 2026).
    Ezekennedy: 'Eze Kennedy',
    Ojoadewale: 'Ojo Adewale',
    Alimustapha: 'Ali Mustapha',
  };
  for (const [joined, want] of Object.entries(split)) assert.equal(splitJoinedName(joined), want, joined);

  // Real single names, and words it cannot read: left exactly as they were.
  for (const one of ['Temitope', 'Babatunde', 'Oluwaseun', 'Oluwafemi', 'Funmilayo', 'Chukwuemeka', 'Toluwalope',
    'Oluwadamilare', 'Femisola', 'Temitayo', 'Abdulrasheed', 'Olamilekan', 'Oluwakemisola', 'Olaoluwakitan',
    'Ifeoluwaposi', 'Adedayo', 'Adebayohsy', 'Sammist', 'Dakarabuja', 'Unclejoemum', 'Drivertest', 'Mailkatchy',
    'Ifeanyichukwu', 'Kenechukwu', 'Somtochukwu', 'Uchechukwu', 'Onyekachukwu', 'Jaquadam', 'Ezekiel', 'Obinna', 'Danjuma', 'Samsonite', 'Tomisinola']) {
    assert.equal(splitJoinedName(one), one, one);
  }
  assert.equal(splitJoinedName('ADEDAYO'), 'Adedayo', 'capitalised as before');
});

test('names learned from two or more people are known; one person, one word, or an email-made name teaches nothing', () => {
  try {
    assert.equal(splitJoinedName('Terkaaondoakaa'), 'Terkaaondoakaa', 'not known yet');
    const words = wordsFromNames([
      { person: 'a', name: 'Terkaa Iorhemba' },
      { person: 'b', name: 'TERKAA Ondoakaa' },
      { person: 'c', name: 'Ondoakaa Musa' },
      { person: 'c', name: 'Musa Ondoakaa' }, // the same person twice counts once
      { person: 'd', name: 'Iorhembamusa' }, // one word: may be a joined name someone typed
      { person: 'e', name: 'Ondoakaa Fake', email: 'ondoakaafake9@gmail.com' }, // made from the email
      { person: 'f', name: 'Fake Wheelers' },
      { person: 'g', name: 'Fake Wheelers' },
      { person: 'h', name: null },
    ]);
    assert.deepEqual([...words].sort(), ['fake', 'ondoakaa', 'terkaa', 'wheelers'], 'in two or more people');
    assert.ok(!words.includes('iorhemba'), 'one person only');
    assert.ok(!words.includes('musa'), 'one person only');
    learnNames(words);
    assert.equal(splitJoinedName('Terkaaondoakaa'), 'Terkaa Ondoakaa');
    assert.equal(splitJoinedName('Johnwheelers'), 'Johnwheelers', 'not-name words are never learned');
    assert.equal(learnNames(['oluwa', 'ltd', 'ab', 'abc', 'x'.repeat(21), 'émile', 'kola']), 1, 'only kola is kept');
  } finally {
    learnNames([]);
  }
});

test('a name made from the email is told apart from one the person typed', () => {
  assert.equal(isEmailMadeName('Timilehinolowu', 'timilehinolowu46@gmail.com'), true);
  assert.equal(isEmailMadeName('Timilehin Olowu', 'timilehinolowu46@gmail.com'), true, 'split counts too');
  assert.equal(isEmailMadeName('Timi Olowu', 'timilehinolowu46@gmail.com'), false);
  assert.equal(isEmailMadeName('Timilehin', null), false);
  assert.equal(isEmailMadeName(null, 'a@b.c'), false);
});

test('the licence name replaces a missing or email-made account name, never a typed one; one-case names are tidied', () => {
  const email = 'ezekennedy4@gmail.com';
  assert.equal(licenceAccountName({ name: null, email }, 'Kennedy Eze'), 'Kennedy Eze');
  assert.equal(licenceAccountName({ name: '  ', email }, 'Kennedy Eze'), 'Kennedy Eze');
  assert.equal(licenceAccountName({ name: 'Ezekennedy', email }, 'KENNEDY  EZE'), 'Kennedy Eze');
  assert.equal(licenceAccountName({ name: 'Eze Kennedy', email }, "kennedy o'neil-eze"), "Kennedy O'Neil-Eze");
  assert.equal(licenceAccountName({ name: 'Ezekennedy', email }, 'Kennedy McEze'), 'Kennedy McEze', 'mixed case kept as typed');
  assert.equal(licenceAccountName({ name: 'Ezekennedy', email }, 'Madu Kennth IKECHUKWU'), 'Madu Kennth Ikechukwu', 'one word in capitals is tidied too');
  assert.equal(licenceAccountName({ name: 'Ezekennedy', email }, "Kennedy McEze O'NEIL"), "Kennedy McEze O'Neil", 'each word on its own');
  assert.equal(licenceAccountName({ name: 'Ken E', email }, 'Kennedy Eze'), null, 'a name they typed stays');
});

test('the licence name becomes the account name on save, and the nightly fix finds email-made names only', async () => {
  const { driverPaperClient } = require('@wheleers/db');
  const stamp = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const make = async (name, email) => {
    const user = await prisma.user.create({ data: { id: randomUUID(), privyDid: `test:name:${randomUUID()}`, role: 'DRIVER', name, email } });
    made.push(user.id);
    const driver = await prisma.driver.create({ data: { userId: user.id } });
    return { user, driver };
  };
  const madeOne = await make('Ezekennedy', `ezekennedy.${stamp}@example.com`);
  const typed = await make('Ken E', `ken.${stamp}@example.com`);
  const later = await make('Ojoadewale', `ojoadewale.${stamp}@example.com`);
  const plain = await prisma.user.create({ data: { id: randomUUID(), privyDid: `test:name:${randomUUID()}`, role: 'RIDER', name: 'Alimustapha', email: `alimustapha.${stamp}@example.com` } });
  made.push(plain.id);
  try {
    await driverPaperClient.saveName(madeOne.driver.id, 'KENNEDY EZE', licenceAccountName);
    assert.equal((await prisma.user.findUnique({ where: { id: madeOne.user.id } })).name, 'Kennedy Eze');
    await driverPaperClient.saveName(typed.driver.id, 'Kenneth Eze', licenceAccountName);
    assert.equal((await prisma.user.findUnique({ where: { id: typed.user.id } })).name, 'Ken E', 'typed name kept');

    // A licence saved before this rule: the nightly fix takes it.
    await prisma.driver.update({ where: { id: later.driver.id }, data: { legalName: 'Adewale Ojo' } });
    const { changes, written } = await fixEmailNames({ apply: false });
    assert.equal(written, 0, 'dry run writes nothing');
    const mine = new Map(changes.filter((c) => made.includes(c.id)).map((c) => [c.id, c]));
    assert.deepEqual(mine.get(later.user.id) && { to: mine.get(later.user.id).to, why: mine.get(later.user.id).why }, { to: 'Adewale Ojo', why: 'licence' });
    assert.deepEqual(mine.get(plain.id) && { to: mine.get(plain.id).to, why: mine.get(plain.id).why }, { to: 'Ali Mustapha', why: 'split' });
    assert.equal(mine.has(typed.user.id), false);
    assert.equal(mine.has(madeOne.user.id), false, 'already has its licence name');
  } finally {
    await prisma.driver.deleteMany({ where: { userId: { in: [madeOne.user.id, typed.user.id, later.user.id] } } });
  }
});

test('an account with no name gets one and keeps it; a real name is never touched', async () => {
  const bare = await prisma.user.create({ data: { id: randomUUID(), privyDid: `test:name:${randomUUID()}`, role: 'DRIVER', email: `timilehinolowu46.${Date.now()}@example.com` } });
  const named = await prisma.user.create({ data: { id: randomUUID(), privyDid: `test:name:${randomUUID()}`, role: 'DRIVER', name: 'Oke Adeyemi', email: `oke.${Date.now()}@example.com` } });
  const fromGoogle = await prisma.user.create({ data: { id: randomUUID(), privyDid: `test:name:${randomUUID()}`, role: 'RIDER', email: `x9.${Date.now()}@example.com` } });
  made.push(bare.id, named.id, fromGoogle.id);

  assert.equal((await fillMissingName(bare)).name, 'Timilehin Olowu');
  assert.equal((await prisma.user.findUnique({ where: { id: bare.id } })).name, 'Timilehin Olowu', 'kept');
  assert.equal((await fillMissingName(named, 'Someone Else')).name, 'Oke Adeyemi');
  assert.equal((await fillMissingName(fromGoogle, 'Ada Obi')).name, 'Ada Obi', "Google's name first");
});

test.after(async () => {
  await prisma.user.deleteMany({ where: { id: { in: made } } }).catch(() => {});
  await prisma.$disconnect();
});

const input = process.argv[2];
if (input === 'hang') while (true) {}
process.stdout.write(input);

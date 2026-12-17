// A speech helper stand-in that answers once and then blocks its thread, as a native model load does.
process.on('message', ({ id }) => process.send({ id, result: 'busy' }, () => { for (;;); }));

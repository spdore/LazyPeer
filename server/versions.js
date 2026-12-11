export function transcriptVersions(saved, preferred = 0) {
  if (saved.versions) return saved.versions;
  const original = saved.original || saved;
  const versions = {
    0: {text: original.text || '', segments: original.segments || [], status: original.text ? 'completed' : 'pending'},
    1: {status: 'missing'}, 2: {status: 'missing'},
  };
  if (saved.original && saved.text && saved.text !== original.text && (preferred === 0 || saved.polishStatus !== 'completed')) versions[0] = {text: saved.text, segments: saved.segments || [], status: 'completed', edited: true};
  if (preferred > 0 && saved.polishStatus === 'completed') versions[preferred] = {text: saved.text, segments: saved.segments || [], status: 'completed'};
  return versions;
}

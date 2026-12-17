// One Piper voice per tier 1 language that has one (Japanese and Korean have none), from the sherpa-onnx tts-models
// release. Ukrainian is left out: uk_UA-ukrainian_tts-medium spoke a 9-word sentence in 0.7 s, because its phonemes do
// not fit the eSpeak frontend of sherpa-onnx. Same entry shape as the voices of models.js: the settings catalog
// imports VOICES and CHECKSUMS. Archive size and sha256, and the sha256 of the onnx file, tokens.txt and MODEL_CARD,
// measured from the release archives on 2026-12-16. sex: from the Piper voice list, not checked by ear; null for a
// voice with several speakers.
const release = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
const piper = (id, name, sex, size, sha256) => ({
  id, kind: 'tts', fallback: true, name, lang: id.slice(0, 2), region: id.slice(3, 5), sex, quality: id.split('-')[2], size, sha256,
  model: id + '.onnx', url: release + '/tts-models/vits-piper-' + id + '.tar.bz2', files: [id + '.onnx', 'tokens.txt', 'MODEL_CARD'],
});

export const VOICES = [
  piper('es_ES-davefx-medium', 'Davefx', 'male', 67184952, 'a3f6beb54a9cb893279f72978a22f807a4d9fc9c7848157b524d5cc7b7f58b22'),
  piper('fr_FR-siwis-medium', 'Siwis', 'female', 67207459, '375909aa30842b3a4efa10b1beb1d761af792960ae6873b4d53889f96c66195b'),
  piper('de_DE-thorsten-medium', 'Thorsten', 'male', 67214254, '50487d9c95fdf2191f31d2588569381063ba1591dcd4c7d4bdd30f12b2191714'),
  piper('it_IT-paola-medium', 'Paola', 'female', 67221173, '7541f75778afa164e44e34baaef63befad7698595df26a95ca944b63ef1a16b4'),
  piper('pt_BR-faber-medium', 'Faber', 'male', 67183065, '7add3f923ad6bc25ca8a192805fd1a64d1b3893e4611c4a9719545a825039a83'),
  piper('nl_NL-ronnie-medium', 'Ronnie', 'male', 67194164, 'd2cc688abf46054eba1d47b3b1406c742ccf66732cd47998a3ee727c1b96c09f'),
  piper('pl_PL-gosia-medium', 'Gosia', 'female', 67211182, '75bd34dcbdc4dd98d763954756b4b34b4208100497c836381542e4d73dcefa9c'),
  piper('ru_RU-irina-medium', 'Irina', 'female', 67153308, '1fc0f54e5e084fe287c07909f2f6e0ba6d857864cf800e3ab80286a4e8233008'),
  piper('tr_TR-dfki-medium', 'DFKI', 'male', 67201221, 'b63babaefcdd63202c7079aba25b72a2013825ad5895e2aeff03d1ae5a5b3bbf'),
  piper('ar_JO-kareem-medium', 'Kareem', 'male', 67177830, '9ebbcea30e0fbd588f7b2cb45ee897d6aeb1bf5791cbc037a7b5a3f641e3dbce'),
  piper('hi_IN-priyamvada-medium', 'Priyamvada', 'female', 67240610, '399d91cc97eb288725633261f26b715f9a971e3bf7ec4fa1d7910cd0080d37eb'),
  piper('zh_CN-huayan-medium', 'Huayan', 'female', 67255926, 'dbdfec42b91d9cee31cce9ff4b3e9c305eb6fbf60546d071f7e46273554cce6b'),
];

// sha256 of each file of `files`, in the same order.
export const CHECKSUMS = {
  'es_ES-davefx-medium': ['6826f9ac3fb4aac5c89c597f76ff32e84e7a0dea9469a6f18d1d387b696163eb', '2619c1a9de1bcf928162f40c583caf39368cfd6b2340c7bcad51dc634411ec36', '17523d253d605b262341aac23226b49686c31992af90236bd0abb7d4d154774d'],
  'fr_FR-siwis-medium': ['b015076c2bedcff22fbedd5da6ffb49b7d0abb2e3bdc51e1a7906e0000e411ed', '87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9', 'bd8b8d079d4d3d2c4cc20345889bbcd586d72f021a132f93357a763eb5232cce'],
  'de_DE-thorsten-medium': ['2d98b40baac55e4206f64114110a3474807e26440b80d465cd202af1e95be5e0', '2619c1a9de1bcf928162f40c583caf39368cfd6b2340c7bcad51dc634411ec36', '5196b5ab0794e6056263a1f37c18bec407b61ac187529bee29d1c366871e5c9e'],
  'it_IT-paola-medium': ['477ab68d8021543decc9e067d12c5fddbc777d81b7b221e233d3c14719a1a6b9', '95064d2a5d6b029c6710f9c83062a4401cbcee9678e419f381ca3b18a690983d', 'c53fd0070dc93b438edbce06728eb83759ba030fff0cce523209ee4a0a6363c0'],
  'pt_BR-faber-medium': ['956b4f1733903891c4ba0973d0603b2a3d8c09c8432fb3bb5203a90a7431daca', '2619c1a9de1bcf928162f40c583caf39368cfd6b2340c7bcad51dc634411ec36', '01f1a5bcfd0538782726059ae407eae9c2dd1b5b35f7298fd53a68de91afe563'],
  'nl_NL-ronnie-medium': ['36052fe7979ad9a15a3e40ca374307f393fb73694ffd573bfe08a95bd794c11a', 'e8a50ae0c75612d18cfcf3f90800dca79f961e3ed97f9574f3535194469187fd', 'f2c1697b528901ba7e7178500d6d06da6fc93ba43129b2f40d13ff1c197d0884'],
  'pl_PL-gosia-medium': ['f22aeb41672b3fb71ff1003863c890e5d2a3632c123b7bc1cac9907119d6cb56', '2619c1a9de1bcf928162f40c583caf39368cfd6b2340c7bcad51dc634411ec36', '6b4de033dfff0da758bbe4d438fd87fbd917ab843bdd83f591fa0f32b8eb5780'],
  'ru_RU-irina-medium': ['44c31fdb9de753d25380b558effb84f250d98acb2cc0971fea78ec40eda98cdd', 'da19d3f9a439574f66c072baafced1d1c79f42d8c5981619ea9274a7ab0dbba5', 'f4fc2deb0e8c6219f29202b8dd06c9638c5ffd50ad5c6b2c90cf1aa59d507593'],
  'tr_TR-dfki-medium': ['80863820bd84984eff9f5cbe4d8c5306743d818f25dfd6f685e5ff17a9bb7ba2', '87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9', 'a3e08c57b9c6d428f8e4fb146512c8b1fb96a68c99d43820ed1dfea6d39cb35f'],
  'ar_JO-kareem-medium': ['e8cf4ac98d47831f8a8150b90d25938b74bb6168cd03f431a8d43aa8bc8d8309', '620e1aecf1a68fea3ba5850d137b0138fa2037c9b372dad13b95a2a215d0849a', '38e1e4f94c4cb9eda041a639096763a8c5681d0be5a5b3e22f990aed6bb4b86e'],
  'hi_IN-priyamvada-medium': ['8871f3e07adb6ca490f8dbcd3956a8647c53c35b5d0a1c2a8d097b3bf721a31b', 'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d', '8ce0324466010a59127fe8cab16416befcca136abf4b57ebd8ad5a2033c2021e'],
  'zh_CN-huayan-medium': ['04234ec24907e9efa7e153669e07d4e0cf6d260adc005323aa929386dae53f86', '2619c1a9de1bcf928162f40c583caf39368cfd6b2340c7bcad51dc634411ec36', '25d7d8f7a03e9382e629c5c4f074176e7ca84e08be12a873022e91fcac98c2c7'],
};

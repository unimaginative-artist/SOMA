import { buildMedicalLivingLibrary } from '../server/research/MedicalLivingLibrary.js';

const result = await buildMedicalLivingLibrary();
console.log(JSON.stringify(result, null, 2));

import path from 'node:path';
import {SecretSanctum} from '../core/SecretSanctum.js';
import {ExchangeCredentialsService} from '../server/finance/ExchangeCredentialsService.js';

// Operator CLI only. No automatic execution, model tool, HTTP route or live restart.
const args=process.argv.slice(2),allowed=new Set(['--root','--store','--apply','--rollback','--expected-current-hash']);
const options={};
try {
    for(let i=0;i<args.length;i++) {
        const flag=args[i];if(!allowed.has(flag)||Object.hasOwn(options,flag)) throw new Error('INVALID_ARGUMENTS');
        if(flag==='--apply') options[flag]=true;
        else {if(!args[i+1]||args[i+1].startsWith('--')) throw new Error('INVALID_ARGUMENTS');options[flag]=args[++i];}
    }
    const root=path.resolve(options['--root']||process.cwd()),which=options['--store']||'all';
    if(!['all','sanctum','exchange'].includes(which)||(options['--rollback']||options['--apply'])&&which==='all') throw new Error('INVALID_ARGUMENTS');
    const stores=which==='all'?{sanctum:new SecretSanctum({root}),exchange:new ExchangeCredentialsService({root})}:
        which==='sanctum'?{sanctum:new SecretSanctum({root})}:{exchange:new ExchangeCredentialsService({root})};
    const result={mode:options['--apply']?'apply':'dry_run',operation:options['--rollback']?'rollback':'migration',stores:{}};
    for(const [name,service] of Object.entries(stores)) {
        result.stores[name]=!options['--apply']?service.describe():options['--rollback']?
            service.store.restoreBackup(options['--rollback'],{expectedCurrentHash:options['--expected-current-hash']}):await service.migrateLegacy();
    }
    console.log(JSON.stringify(result));
} catch(error) {
    // Never serialize decrypted credentials, exception objects or caller arguments.
    console.error(JSON.stringify({success:false,code:error.code||'CREDENTIAL_MIGRATION_FAILED'}));process.exitCode=1;
}

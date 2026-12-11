import fetch from 'node-fetch';

(async () => {
    const apiKey = process.env.MAX_PRIME_API_KEY?.trim();
    if (!apiKey) throw new Error("Set MAX_PRIME_API_KEY before running this test.");
    try {
        console.log('Sending monitor request to MAX for soma-chat...');
        const res2 = await fetch('http://127.0.0.1:3100/api/tools/discord/monitor', {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({ channelName: "soma-chat", enable: true })
        });
        const monitorResult = await res2.json();
        console.log('Monitor Result:', monitorResult);
        
    } catch (e) {
        console.error(e);
    }
})();

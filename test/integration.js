const net = require('node:net');
const path = require('path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Projector is not always on', getHarness => {
            const statusDelay = 1000;
            const sockets = [];
            let queries = [];
            let harness;

            // Only knows the power query. Password, random number and digest are the example from the PJLink specification
            const projector = net.createServer(socket => {
                let expected = '5d8409bc1c3fa39749434aa3a5c38682%1POWR ?\r';
                sockets.push(socket);
                socket.on('error', () => {});
                socket.on('data', data => {
                    if (data.toString() !== expected) {
                        expected = undefined; // from now on it only waits for the disconnect
                        socket.write('PJLINK ERRA\r');
                        return;
                    }
                    expected = '%1POWR ?\r';
                    queries.push(Date.now());
                    socket.write(`%1POWR=${sockets.length > 1 ? 1 : 0}\r`); // is switched on before the second connection
                });
                socket.write('PJLINK 1 498e4a67\r');
            });

            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

            before(async function () {
                this.timeout(60000);
                harness = getHarness();
                await new Promise(resolve => projector.listen(0, '127.0.0.1', resolve));
                await harness.changeAdapterConfig('pjlink', {
                    native: {
                        port: projector.address().port,
                        password: 'JBMIAProjectorLink',
                        socketTimeout: 800, // the default up to version 0.1.2
                        statusDelay,
                        reconnectDelay: 2 * statusDelay,
                        skippedCyclesAfterPowerOn: 20, // must not delay the queries after a reconnect
                    },
                });
                await harness.startAdapterAndWait(true);
            });

            after(() => projector.close());

            it('should keep the connection between two status queries', async function () {
                this.timeout(10000);
                await wait(4.5 * statusDelay);
                expect(sockets).to.have.lengthOf(1);
            });

            it('should reconnect and go on with one query per status interval', async function () {
                this.timeout(15000);
                sockets.at(-1).destroy();
                await wait(3.5 * statusDelay);
                expect((await harness.states.getState('pjlink.0.info.connection')).val).to.be.true;
                expect(harness.hasLog('PJLink error', 'error')).to.be.false;

                queries = [];
                while (queries.length < 5) {
                    await wait(100);
                }
                expect((queries[4] - queries[0]) / 4).to.be.closeTo(statusDelay, 0.3 * statusDelay);
            });
        });
    },
});

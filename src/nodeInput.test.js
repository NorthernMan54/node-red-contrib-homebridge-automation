const { EventEmitter } = require('node:events');
const HbBaseNode = require('./hbBaseNode');
const HbControlNode = require('./hbControlNode');
const HbResumeNode = require('./hbResumeNode');

const RED = {
  nodes: {
    createNode: (node) => {
      const emitter = new EventEmitter();
      node.on = emitter.on.bind(emitter);
      node.emit = emitter.emit.bind(emitter);
      node.error = vi.fn();
      node.warn = vi.fn();
      node.status = vi.fn();
      node.send = vi.fn();
    },
    getNode: () => ({ registerClientNode: vi.fn(), unregisterClientNode: vi.fn() }),
  },
};

const makeDevice = (type = 'Lightbulb') => {
  const device = {
    type,
    values: { On: true, Brightness: 50 },
    instance: { name: 'Homebridge' },
    accessoryInformation: { Manufacturer: 'Test' },
    setCharacteristicsByTypes: vi.fn(async (values) => ({ values })),
    getResource: vi.fn(async () => Buffer.from('image')),
  };
  return device;
};

const makeNode = (Type, device = makeDevice()) => {
  const node = new Type({ type: 'test', name: 'Lamp', Service: 'Lightbulb', conf: 'conf' }, RED);
  node.hbDevice = device;
  return node;
};

// Sends a message the way Node-RED does, and collects anything that would reach the process uncaught
const input = async (node, message) => {
  const rejections = [];
  const onRejection = (error) => rejections.push(error);
  process.on('unhandledRejection', onRejection);
  const send = vi.fn();
  const done = vi.fn();
  try {
    node.emit('input', message, send, done);
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  return { send, done, rejections };
};

const circular = { On: true };
circular.self = circular;

describe('Control node', () => {
  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'ON'],
    ['a number', 1],
  ])('reports an invalid payload when it is %s', async (_name, payload) => {
    const node = makeNode(HbControlNode);
    const { done, rejections } = await input(node, { payload });

    expect(rejections).toEqual([]);
    expect(node.error).toHaveBeenCalledWith(expect.stringContaining('Invalid payload'));
    expect(node.status).toHaveBeenLastCalledWith({ text: 'Invalid payload', shape: 'ring', fill: 'red' });
    expect(node.hbDevice.setCharacteristicsByTypes).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledTimes(1);
  });

  test('still sends a valid payload, without unknown characteristics', async () => {
    const node = makeNode(HbControlNode);
    const { done, rejections } = await input(node, { payload: { On: true, Brightness: 20, Wrong: 1 } });

    expect(rejections).toEqual([]);
    expect(node.hbDevice.setCharacteristicsByTypes).toHaveBeenCalledWith({ On: true, Brightness: 20 });
    expect(node.warn).toHaveBeenCalledWith('Unhandled Characteristic \'Wrong\'');
    expect(done.mock.calls).toEqual([[]]);
  });

  test('a payload that can\'t be converted to JSON is not fatal', async () => {
    const node = makeNode(HbControlNode);
    const { done, rejections } = await input(node, { payload: { ...circular } });

    expect(rejections).toEqual([]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'snapshot'],
    ['a timestamp', 1765900000000],
    ['an object', { anything: true }],
  ])('a camera sends an image when the payload is %s', async (_name, payload) => {
    const node = makeNode(HbControlNode, makeDevice('CameraRTPStreamManagement'));
    const { send, done, rejections } = await input(node, { topic: 'keep', payload });

    expect(rejections).toEqual([]);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ topic: 'keep', payload: Buffer.from('image') }));
    expect(node.warn).not.toHaveBeenCalled();
    expect(done.mock.calls).toEqual([[]]);
  });
});

// @homebridge/hap-client answers with nothing when the bridge stops responding
describe('Control node without an answer from the bridge', () => {
  test('a write that was accepted shows the values sent', async () => {
    const node = makeNode(HbControlNode);
    node.hbDevice.setCharacteristicsByTypes.mockResolvedValue(undefined);
    const { done } = await input(node, { payload: { On: true } });

    expect(node.error).not.toHaveBeenCalled();
    expect(node.status).toHaveBeenLastCalledWith({ text: '{"On":true}', shape: 'dot', fill: 'green' });
    expect(done.mock.calls).toEqual([[]]);
  });

  test('a camera without an image reports it and sends nothing', async () => {
    const node = makeNode(HbControlNode, makeDevice('CameraRTPStreamManagement'));
    node.hbDevice.getResource.mockResolvedValue(undefined);
    const { send, done } = await input(node, { payload: true });

    expect(send).not.toHaveBeenCalled();
    expect(node.status).toHaveBeenLastCalledWith({ text: 'No image', shape: 'ring', fill: 'red' });
    expect(done.mock.calls).toEqual([['No image received from Lamp']]);
  });
});

describe('Resume node', () => {
  test.each([['null', null], ['undefined', undefined]])('warns about an invalid payload when it is %s', async (_name, payload) => {
    const node = makeNode(HbResumeNode);
    const { send, done, rejections } = await input(node, { payload });

    expect(rejections).toEqual([]);
    expect(node.warn).toHaveBeenCalledWith(expect.stringContaining('Invalid payload'));
    expect(send).not.toHaveBeenCalled();
    expect(done.mock.calls).toEqual([[]]);
  });

  describe('state saved before a temporary change', () => {
    const setup = async (original) => {
      const device = makeDevice();
      device.values = { ...original };
      const node = makeNode(HbResumeNode, device);
      node.lastOutputTime = Date.now() - 60000;
      await input(node, { payload: { On: true, Brightness: 100 } });
      return { node, device };
    };

    test('is not overwritten by a late event caused by the change', async () => {
      const { node, device } = await setup({ On: true, Brightness: 20 });
      // more than 1 second later, the device reports the new value
      node.lastOutputTime = Date.now() - 5000;
      device.values = { On: true, Brightness: 100 };
      node.handleHBEventMessage({ serviceName: 'Lamp', values: device.values });

      const { send } = await input(node, { payload: { On: false } });
      expect(send.mock.calls[0][0].payload).toEqual({ On: true, Brightness: 20 });
    });

    test('is not overwritten by a second On while the change is pending', async () => {
      const { node, device } = await setup({ On: true, Brightness: 20 });
      device.values = { On: true, Brightness: 100 };
      node.lastOutputTime = Date.now() - 5000;
      await input(node, { payload: { On: true, Brightness: 100 } });

      const { send } = await input(node, { payload: { On: false } });
      expect(send.mock.calls[0][0].payload).toEqual({ On: true, Brightness: 20 });
    });

    test('saves the state again for a change after a resume', async () => {
      const { node, device } = await setup({ On: true, Brightness: 20 });
      await input(node, { payload: { On: false } });
      device.values = { On: true, Brightness: 50 };
      await input(node, { payload: { On: true, Brightness: 100 } });
      const { send } = await input(node, { payload: { On: false } });
      expect(send.mock.calls[0][0].payload).toEqual({ On: true, Brightness: 50 });
    });

    test('still captures an external change made before the change', async () => {
      const device = makeDevice();
      const node = makeNode(HbResumeNode, device);
      node.lastOutputTime = Date.now() - 60000;
      device.values = { On: true, Brightness: 70 };
      node.handleHBEventMessage({ serviceName: 'Lamp', values: device.values });
      expect(node.storedState).toEqual({ On: true, Brightness: 70 });
    });
  });
});

describe('Any node', () => {
  test.each([
    ['throws', () => {
      throw new Error('broken');
    }],
    ['rejects', async () => {
      throw new Error('broken');
    }],
  ])('reports an error when its handler %s', async (_name, handleInput) => {
    class BrokenNode extends HbBaseNode {
      handleInput() {
        return handleInput();
      }
    }
    const node = makeNode(BrokenNode);
    const { done, rejections } = await input(node, { payload: {} });

    expect(rejections).toEqual([]);
    expect(done.mock.calls).toEqual([[expect.objectContaining({ message: 'broken' })]]);
    expect(node.status).toHaveBeenLastCalledWith({ text: 'broken', shape: 'ring', fill: 'red' });
  });
});

import { Text } from 'react-native';

import * as root from '@/app/_layout';
import { fireEvent, renderRouter, screen, settle } from '@/testing/render';

afterEach(() => jest.restoreAllMocks());

it('lets the user retry a failed screen without displaying private error details', async () => {
  let unavailable = true;
  function Home() {
    if (unavailable) throw new Error('private habit name');
    return <Text>Home restored</Text>;
  }

  // react reports the deliberate render error even when the boundary handles it.
  jest.spyOn(console, 'error').mockImplementation(() => {});
  renderRouter({ _layout: root, '(product)/index': Home, sample: () => null });
  await settle();
  expect(screen.queryByText(/private habit name/)).toBeNull();
  unavailable = false;
  fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await settle();
  expect(screen.getByText('Home restored')).toBeTruthy();
});

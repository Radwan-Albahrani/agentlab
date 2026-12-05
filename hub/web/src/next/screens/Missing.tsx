import { Link } from 'react-router';
import { Button, EmptyState, Icon, Screen } from '../ds';

export default function Missing() {
  return (
    <Screen title="Not here">
      <EmptyState
        icon={<Icon name="search" />}
        title="This page isn't in the new hub yet"
        action={
          <Button variant="tinted" render={<Link to="/next" />}>
            Go to Needs you
          </Button>
        }
      >
        The classic hub still has it.
      </EmptyState>
    </Screen>
  );
}
